import { normalizeVideoSettlementDisplays, type VideoSettlementDisplay } from './videoSettlementDisplay.js';
import { groupUsageCostRows, normalizeUsageBillingSource, type UsageBillingSource } from '@cindy/maker-shared/usage-cost-details';
import { normalizeGenerationTrace, type GenerationTrace } from '@cindy/maker-shared/usage-format';
import {
  legacyUsdMoney,
  normalizeRegionalMoney,
  type RegionalMoney,
} from './regionalMoney.js';

type TokenCounts = Pick<TurnUsageDetails, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreateTokens'>;
type ModelTokenUsage = TokenCounts & UsageBillingSource & { model: string };
const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;

export interface TurnUsageDetails extends UsageBillingSource {
  actualAmounts?: RegionalMoney[];
  userTurnAmounts?: RegionalMoney[];
  userTurnConversationAmounts?: RegionalMoney[];
  additionalCosts?: RegionalMoney[];
  videoSettlements?: VideoSettlementDisplay[];
  estimatedAmounts?: RegionalMoney[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  totalTokens: number;
  durationMs?: number;
  turnDurationMs?: number;
  cacheHitRate: number | null;
  cacheUsageUnavailable?: true;
  steps?: number;
  stepContextTokens?: number;
  maxRequestInputTokens?: number;
  firstUserRound?: true;
  model?: string;
  perModelTokens?: ModelTokenUsage[];
  hasUnpricedUsage?: true;
  models?: string[];
  perModelCost?: Array<{ model: string; money: RegionalMoney } & UsageBillingSource>;
  trace?: GenerationTrace;
}

export interface BuildTurnUsageDetailsInput extends UsageBillingSource {
  actualAmounts?: RegionalMoney[];
  userTurnAmounts?: RegionalMoney[];
  userTurnConversationAmounts?: RegionalMoney[];
  additionalCosts?: RegionalMoney[];
  videoSettlements?: VideoSettlementDisplay[];
  estimatedAmounts?: RegionalMoney[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheUsageUnavailable?: true;
  cacheCreateTokens?: number;
  steps?: number;
  stepContextTokens?: number;
  maxRequestInputTokens?: number;
  model?: string | null;
  models?: Array<string | null | undefined> | readonly (string | null | undefined)[];
  perModelTokens?: readonly ModelTokenUsage[];
  hasUnpricedUsage?: boolean;
  perModelCost?: ReadonlyArray<
    | (UsageBillingSource & {
        model?: string | null;
        money?: RegionalMoney | null;
        costUsd?: number | null;
      })
    | null
    | undefined
  >;
  costUsdIsEstimate?: boolean;
  durationMs?: number;
  turnDurationMs?: number;
  firstUserRound?: boolean;
  trace?: unknown;
}

function sanitizeToken(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function sanitizeDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function sanitizeModel(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function uniqueModels(models: BuildTurnUsageDetailsInput['models']): string[] | undefined {
  if (!models) return undefined;
  const out: string[] = [];
  for (const model of models) {
    const normalized = sanitizeModel(model);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizePerModelCost(
  list: BuildTurnUsageDetailsInput['perModelCost'],
  costUsdIsEstimate?: boolean,
): TurnUsageDetails['perModelCost'] {
  if (!list || !Array.isArray(list)) return undefined;
  const rows: NonNullable<TurnUsageDetails['perModelCost']> = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const model = sanitizeModel(item.model);
    const structured = normalizeRegionalMoney(item.money);
    const legacy =
      typeof item.costUsd === 'number' && Number.isFinite(item.costUsd) && item.costUsd > 0
        ? legacyUsdMoney(item.costUsd, costUsdIsEstimate)
        : undefined;
    const money = structured ?? legacy;
    if (!model || !money || money.amount <= 0) continue;
    rows.push({ model, money, ...normalizeUsageBillingSource(item) });
  }
  return rows.length ? groupUsageCostRows(rows.map(row => ({ ...row, category: 'conversation' })))
    .map(row => ({ model: row.model, money: row.money, ...normalizeUsageBillingSource(row) })) : undefined;
}

function normalizeModelTokenRows(value: unknown, totals: TokenCounts): ModelTokenUsage[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const grouped = new Map<string, ModelTokenUsage>();
  const sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
  for (const row of value) {
    if (!row || typeof row !== 'object') return undefined;
    const model = sanitizeModel(row.model);
    if (!model || !tokenFields.every(key => Number.isSafeInteger(row[key]) && row[key] >= 0)) return undefined;
    const source = normalizeUsageBillingSource(row);
    const key = JSON.stringify([model, source.providerId, source.billingSource, source.providerName]);
    const entry = grouped.get(key) ?? { model, ...source, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    for (const field of tokenFields) {
      entry[field] += row[field];
      sum[field] += row[field];
    }
    grouped.set(key, entry);
  }
  return tokenFields.every(key => Number.isSafeInteger(sum[key]) && sum[key] === totals[key])
    ? [...grouped.values()] : undefined;
}

export function aggregateTurnUsageDetails(
  detailsList: readonly (TurnUsageDetails | null | undefined)[],
): TurnUsageDetails | null {
  const details = detailsList.filter(
    (item): item is TurnUsageDetails =>
      Boolean(item && (item.totalTokens > 0 || item.turnDurationMs !== undefined || item.additionalCosts?.length || item.userTurnAmounts?.length || item.userTurnConversationAmounts?.length || item.actualAmounts?.length || item.perModelCost?.length || item.videoSettlements?.length)),
  );
  if (details.length === 0) return null;

  const modelNames: string[] = [];
  const addModel = (model: string | undefined) => {
    if (model && !modelNames.includes(model)) modelNames.push(model);
  };
  const perModel: NonNullable<TurnUsageDetails['perModelCost']> = [];
  for (const detail of details) {
    addModel(detail.model);
    for (const model of detail.models ?? []) addModel(model);
    for (const item of detail.perModelCost ?? []) {
      perModel.push({ ...(item.billingSource && item.billingSource !== detail.billingSource
        ? {} : normalizeUsageBillingSource(detail)), ...item });
    }
  }

  const hasCompleteOutputTiming = details.every(
    (detail) => detail.outputTokens <= 0 || detail.durationMs !== undefined,
  );
  const durationMs = hasCompleteOutputTiming
    ? details.reduce(
        (sum, item) => sum + (item.outputTokens > 0 ? (item.durationMs ?? 0) : 0),
        0,
      ) || undefined
    : undefined;
  const turnDurationMs =
    details.reduce((max, item) => Math.max(max, item.turnDurationMs ?? 0), 0) || undefined;
  const steps = details.reduce((sum, item) => sum + (item.steps ?? 0), 0);
  const stepContextTokens =
    steps > 0
      ? Math.round(
          details.reduce((sum, item) => sum + (item.steps ?? 0) * (item.stepContextTokens ?? 0), 0) /
            steps,
        )
      : undefined;
  const inputBearingDetails = details.filter(
    (item) => item.inputTokens + item.cacheReadTokens + item.cacheCreateTokens > 0,
  );
  const maxRequestInputTokens =
    inputBearingDetails.length > 0 &&
    inputBearingDetails.every((item) => typeof item.maxRequestInputTokens === 'number' && item.maxRequestInputTokens > 0)
      ? inputBearingDetails.reduce((max, item) => Math.max(max, item.maxRequestInputTokens!), 0)
      : undefined;

  return buildTurnUsageDetails({
    inputTokens: details.reduce((sum, item) => sum + item.inputTokens, 0),
    outputTokens: details.reduce((sum, item) => sum + item.outputTokens, 0),
    cacheUsageUnavailable: details.some(item => item.cacheUsageUnavailable) ? true : undefined,
    cacheReadTokens: details.reduce((sum, item) => sum + item.cacheReadTokens, 0),
    cacheCreateTokens: details.reduce((sum, item) => sum + item.cacheCreateTokens, 0),
    durationMs,
    turnDurationMs,
    steps,
    stepContextTokens,
    maxRequestInputTokens,
    model: modelNames.length === 1 ? modelNames[0] : undefined,
    models: modelNames,
    perModelTokens: details.flatMap(item => item.perModelTokens ?? []),
    hasUnpricedUsage: details.some(item => item.hasUnpricedUsage),
    perModelCost: perModel,
    userTurnAmounts: details.at(-1)?.userTurnAmounts,
    userTurnConversationAmounts: details.at(-1)?.userTurnConversationAmounts,
    additionalCosts: [...details].reverse().find(detail => detail.additionalCosts)?.additionalCosts,
    videoSettlements: [...details].reverse().find(detail => detail.videoSettlements)?.videoSettlements,
    firstUserRound: details.some((detail) => detail.firstUserRound === true),
    trace: [...details].reverse().find(detail => detail.trace)?.trace,
  });
}

export function mergeTurnUsageDetailsForMessage(
  existing: TurnUsageDetails | null | undefined,
  incoming: TurnUsageDetails,
): TurnUsageDetails {
  if (!existing) return incoming;
  if (incoming.outputTokens <= 0 && existing.outputTokens > 0) {
    const merged = aggregateTurnUsageDetails([existing, incoming]) ?? incoming;
    return { ...merged,
      ...(incoming.actualAmounts && { actualAmounts: incoming.actualAmounts }),
      ...(incoming.estimatedAmounts && { estimatedAmounts: incoming.estimatedAmounts }),
    };
  }
  const turnDurationMs = Math.max(existing.turnDurationMs ?? 0, incoming.turnDurationMs ?? 0);
  const base = incoming.totalTokens > 0 ? incoming : existing.totalTokens > 0 ? existing : incoming;
  return {
    ...base,
    ...(incoming.userTurnAmounts && { userTurnAmounts: incoming.userTurnAmounts }),
    ...(incoming.userTurnConversationAmounts && { userTurnConversationAmounts: incoming.userTurnConversationAmounts }),
    ...((incoming.videoSettlements ?? existing.videoSettlements) && { videoSettlements: incoming.videoSettlements ?? existing.videoSettlements }),
    ...(turnDurationMs > 0 ? { turnDurationMs } : {}),
  };
}

export function buildTurnUsageDetails(input: BuildTurnUsageDetailsInput): TurnUsageDetails | null {
  const inputTokens = sanitizeToken(input.inputTokens);
  const outputTokens = sanitizeToken(input.outputTokens);
  const cacheReadTokens = sanitizeToken(input.cacheReadTokens);
  const cacheCreateTokens = sanitizeToken(input.cacheCreateTokens);
  const steps = sanitizeToken(input.steps);
  const stepContextTokens = sanitizeToken(input.stepContextTokens);
  const maxRequestInputTokens = sanitizeToken(input.maxRequestInputTokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
  const durationMs = sanitizeDuration(input.durationMs);
  const turnDurationMs = sanitizeDuration(input.turnDurationMs);
  const actualAmounts = input.actualAmounts?.map(normalizeRegionalMoney)
    .filter((value): value is RegionalMoney => value?.kind === 'actual-cost' && value.amount > 0);
  const userTurnAmounts = input.userTurnAmounts?.map(normalizeRegionalMoney)
    .filter((value): value is RegionalMoney => !!value && value.amount > 0);
  const userTurnConversationAmounts = input.userTurnConversationAmounts?.map(normalizeRegionalMoney)
    .filter((value): value is RegionalMoney => !!value && value.amount > 0);
  const estimatedAmounts = input.estimatedAmounts?.map(normalizeRegionalMoney)
    .filter((value): value is RegionalMoney => value?.kind === 'value-estimate' && value.amount > 0);
  const perModelCost = sanitizePerModelCost(input.perModelCost, input.costUsdIsEstimate);
  const videoSettlements = normalizeVideoSettlementDisplays(input.videoSettlements);
  const additionalCosts = input.additionalCosts?.map(normalizeRegionalMoney).filter((money): money is RegionalMoney => !!money);
  if (totalTokens <= 0 && !input.cacheUsageUnavailable && turnDurationMs === undefined && !additionalCosts?.length && !estimatedAmounts?.length && !actualAmounts?.length && !userTurnAmounts?.length && !userTurnConversationAmounts?.length && !perModelCost?.length && !videoSettlements?.length) return null;

  const cacheDenominator = inputTokens + cacheReadTokens + cacheCreateTokens;
  const cacheHitRate = !input.cacheUsageUnavailable && cacheDenominator > 0 ? cacheReadTokens / cacheDenominator : null;
  const model = sanitizeModel(input.model);
  const models = uniqueModels(input.models);
  const perModelTokens = normalizeModelTokenRows(input.perModelTokens, { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens });
  const trace = normalizeGenerationTrace(input.trace);

  return {
    ...normalizeUsageBillingSource(input),
    ...(additionalCosts?.length ? { additionalCosts } : {}),
    ...(videoSettlements ? { videoSettlements } : {}),
    ...(actualAmounts?.length && { actualAmounts }),
    ...(userTurnAmounts?.length && { userTurnAmounts }),
    ...(userTurnConversationAmounts?.length && { userTurnConversationAmounts }),
    ...(estimatedAmounts?.length ? { estimatedAmounts } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    totalTokens,
    cacheHitRate,
    ...(input.cacheUsageUnavailable ? { cacheUsageUnavailable: true } : {}),
    ...(steps > 0 && stepContextTokens > 0 ? { steps, stepContextTokens } : {}),
    ...(maxRequestInputTokens > 0 ? { maxRequestInputTokens } : {}),
    ...(durationMs ? { durationMs } : {}),
    ...(turnDurationMs ? { turnDurationMs } : {}),
    ...(model ? { model } : {}),
    ...(models ? { models } : {}),
    ...(perModelCost ? { perModelCost } : {}),
    ...(perModelTokens ? { perModelTokens } : {}),
    ...(input.hasUnpricedUsage ? { hasUnpricedUsage: true } : {}),
    ...(input.firstUserRound === true ? { firstUserRound: true as const } : {}),
    ...(trace ? { trace } : {}),
  };
}

export function normalizeTurnUsageDetails(value: unknown, costUsdIsEstimate = false): TurnUsageDetails | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  return (
    buildTurnUsageDetails({
      ...normalizeUsageBillingSource(raw),
      costUsdIsEstimate,
      actualAmounts: Array.isArray(raw.actualAmounts) ? raw.actualAmounts : undefined,
      userTurnAmounts: Array.isArray(raw.userTurnAmounts) ? raw.userTurnAmounts : undefined,
      userTurnConversationAmounts: Array.isArray(raw.userTurnConversationAmounts) ? raw.userTurnConversationAmounts : undefined,
      estimatedAmounts: Array.isArray(raw.estimatedAmounts) ? raw.estimatedAmounts : undefined,
      videoSettlements: normalizeVideoSettlementDisplays(raw.videoSettlements),
      additionalCosts: Array.isArray(raw.additionalCosts) ? raw.additionalCosts as RegionalMoney[] : undefined,
      inputTokens: typeof raw.inputTokens === 'number' ? raw.inputTokens : undefined,
      outputTokens: typeof raw.outputTokens === 'number' ? raw.outputTokens : undefined,
      cacheUsageUnavailable: raw.cacheUsageUnavailable === true ? true : undefined,
      cacheReadTokens: typeof raw.cacheReadTokens === 'number' ? raw.cacheReadTokens : undefined,
      cacheCreateTokens:
        typeof raw.cacheCreateTokens === 'number' ? raw.cacheCreateTokens : undefined,
      model: typeof raw.model === 'string' ? raw.model : undefined,
      models: Array.isArray(raw.models)
        ? raw.models.filter((m): m is string => typeof m === 'string')
        : undefined,
      durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
      turnDurationMs: typeof raw.turnDurationMs === 'number' ? raw.turnDurationMs : undefined,
      steps: typeof raw.steps === 'number' ? raw.steps : undefined,
      stepContextTokens:
        typeof raw.stepContextTokens === 'number' ? raw.stepContextTokens : undefined,
      maxRequestInputTokens:
        typeof raw.maxRequestInputTokens === 'number' ? raw.maxRequestInputTokens : undefined,
      firstUserRound: raw.firstUserRound === true,
      perModelTokens: Array.isArray(raw.perModelTokens) ? raw.perModelTokens : undefined,
      hasUnpricedUsage: raw.hasUnpricedUsage === true,
      trace: raw.trace,
      perModelCost: Array.isArray(raw.perModelCost)
        ? raw.perModelCost.map((e) =>
            e && typeof e === 'object'
              ? {
                  ...normalizeUsageBillingSource(e),
                  model: (e as Record<string, unknown>).model as string | null | undefined,
                  money: (e as Record<string, unknown>).money as RegionalMoney | null | undefined,
                  costUsd: (e as Record<string, unknown>).costUsd as number | null | undefined,
                }
              : null,
          )
        : undefined,
    }) ?? undefined
  );
}
