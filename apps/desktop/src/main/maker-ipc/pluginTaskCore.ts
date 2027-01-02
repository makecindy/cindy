import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { messageUsageCostRows, type UsageCostMoney, type UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import type { ModelRegistry } from '@cindy/model-providers';
import {
  catalogReferenceModelKey,
  computeReferencePriceTokensMoney,
  getModelPriceQuote,
  modelPriceQuoteCandidates,
  resolveCatalogModelReferencePrice,
} from '../../shared/modelPriceQuote.js';
import type { ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { usdToCnyRate } from '../../shared/usdCnyRate.js';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import {
  dailySessionUsage,
  messages,
  orcaTeams,
  orcaWorkerCreationReservations,
  orcaWorkers,
  sessions,
} from '../localDb/schema.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import type { workerCapacitySnapshot } from './orcaWorkerCreationService.js';
import { PluginTaskError } from './pluginTaskError.js';
import { isPluginTaskPermissionAllowed } from './pluginTaskService.js';
import { pluginWorkerCompletedAt, pluginWorkerFailedAt } from './pluginWorkerCompletion.js';

interface PluginTaskAccess {
  getCurrentDbClientSnapshot(): CurrentDbClientSnapshot | null;
  getTask(pluginId: string, taskId: string): Promise<{ taskId: string }>;
}

interface PluginTaskOpenDeps extends PluginTaskAccess {
  assertCallerCurrent(): void;
  presentMobileTask(pluginId: string, pageId: string, taskId: string): boolean;
  hasDesktopWindow(): boolean;
  openDesktopTask(taskId: string): void;
}

export async function openPluginTask(
  pluginId: string,
  request: { taskId: string; mobilePageId?: string },
  deps: PluginTaskOpenDeps,
) {
  const snapshot = deps.getCurrentDbClientSnapshot();
  const { taskId } = await deps.getTask(pluginId, request.taskId);
  deps.assertCallerCurrent();
  if (snapshot !== deps.getCurrentDbClientSnapshot()) throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
  if (request.mobilePageId) {
    if (!deps.presentMobileTask(pluginId, request.mobilePageId, taskId)) {
      throw new PluginTaskError('HOST_NOT_READY', 'Mobile plugin page is unavailable', true);
    }
  } else {
    if (!deps.hasDesktopWindow()) throw new PluginTaskError('HOST_NOT_READY', 'Main window is unavailable', true);
    deps.openDesktopTask(taskId);
  }
  return { opened: true, taskId };
}

type SessionContextWindowRow = Partial<Pick<typeof sessions.$inferSelect,
  'contextWindow' | 'contextWindowRuntime' | 'contextTokens' | 'clearedAt' |
  'model' | 'providerId' | 'agentKind' | 'parentSessionId' | 'forkedAtMessageId' |
  'pendingModelChoice'>> & {
  hasCustomContextWindowBudget?: boolean;
};

type WorkerSessionRow = Pick<typeof sessions.$inferSelect,
  'createdAt' | 'activeTurnStartedAt' | 'lastTurnEndedAt' | 'totalTokenUsage' | 'totalCostCurrency' |
  'totalCostAmount' | 'totalCostIsApproximate' | 'permissionMode' | 'providerId' | 'fastMode'> &
  Partial<Pick<typeof sessions.$inferSelect, 'status'>> &
  SessionContextWindowRow;

type SessionCostRow = Pick<typeof sessions.$inferSelect,
  'totalCostCurrency' | 'totalCostAmount' | 'totalCostIsApproximate'>;

type WorkspaceWorker = { session_id: string; status: string; archived?: boolean };
type WorkspaceView = { ok: true; workers: readonly WorkspaceWorker[]; workflow?: { workflow_id: string; status?: string } | null };

interface PluginTaskTeamDeps<Workspace extends WorkspaceView> extends PluginTaskAccess {
  inputQueue: {
    ensureQueueRestored(taskId: string): Promise<unknown>;
    isQueueRestored(taskId: string): boolean;
    getQueueControlSnapshot(taskId: string): { pendingQueue: readonly unknown[] };
  };
  readWorkspace(taskId: string): Promise<Workspace | { ok: false }>;
  readWorkerCompletion(snapshot: CurrentDbClientSnapshot, sessionId: string, status: string): Promise<{
    row?: WorkerSessionRow;
    completedAt: number | null;
    failedAt?: number | null;
    status: string;
  }>;
  getSession(sessionId: string): {
    isTurnRunning(): boolean;
    getTurnControlSnapshot(): { pendingInteractionCount: number };
  } | null | undefined;
  readCapacity(occupiedSlots: number): ReturnType<typeof workerCapacitySnapshot>;
  readGatewayPricing?: () => Promise<ModelPricingCatalog | null | undefined> | ModelPricingCatalog | null | undefined;
  hasCustomContextWindowBudget?: (sessionId: string) => boolean;
}

export interface PluginSessionMessageRow {
  sessionId: string;
  role: string;
  createdAt: number;
  agentMeta: string | null;
  agentKind?: string | null;
  rewindAt?: number | null;
}

export interface PluginSessionMessageUsageSummary {
  tokens: number;
  usdTotal: number;
  pricedRowCount: number;
  hasActual: boolean;
  hasEstimate: boolean;
  hasCny: boolean;
  approximate: boolean;
  hasUnpricedTurn: boolean;
}

export type PluginSessionCostBasis = 'actual' | 'reference' | 'mixed' | 'unknown';

export interface PluginSessionCostUsage {
  costUSD: number | null;
  approximate: boolean;
  costBasis: PluginSessionCostBasis;
  reason: string | null;
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseMetaObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
  }
  return {};
}

function turnUsageDetailsTokens(details: Record<string, unknown>): number {
  const total = nonNegativeFinite(details.totalTokens);
  if (total > 0) return total;
  return (
    nonNegativeFinite(details.inputTokens) +
    nonNegativeFinite(details.outputTokens) +
    nonNegativeFinite(details.cacheReadTokens) +
    nonNegativeFinite(details.cacheCreateTokens)
  );
}

interface TurnTokenEntry {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
}

function isGatewayBilling(source: { billingSource?: unknown; providerId?: unknown } | null | undefined): boolean {
  return source?.billingSource === 'cindy-ai' || source?.providerId === 'xd';
}

function extractTurnTokenEntries(details: Record<string, unknown>): {
  entries: TurnTokenEntry[];
  complete: boolean;
} {
  const rawPerModel = Array.isArray(details.perModelTokens) ? details.perModelTokens : [];
  const entries: TurnTokenEntry[] = rawPerModel.length > 0
    ? rawPerModel
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
        .map(item => ({
          model: typeof item.model === 'string' ? item.model : '',
          input: nonNegativeFinite(item.inputTokens),
          output: nonNegativeFinite(item.outputTokens),
          cacheRead: nonNegativeFinite(item.cacheReadTokens),
          cacheCreate: nonNegativeFinite(item.cacheCreateTokens),
        }))
    : [{
        model: typeof details.model === 'string'
          ? details.model
          : Array.isArray(details.models) && details.models.length === 1 && typeof details.models[0] === 'string'
            ? details.models[0]
            : '',
        input: nonNegativeFinite(details.inputTokens),
        output: nonNegativeFinite(details.outputTokens),
        cacheRead: nonNegativeFinite(details.cacheReadTokens),
        cacheCreate: nonNegativeFinite(details.cacheCreateTokens),
      }];
  const totalBreakdown = entries.reduce((sum, entry) =>
    sum + entry.input + entry.output + entry.cacheRead + entry.cacheCreate, 0);
  return { entries, complete: totalBreakdown === turnUsageDetailsTokens(details) };
}

function maxRequestInputTokensFromDetails(details: Record<string, unknown>): number | undefined {
  const value = details.maxRequestInputTokens;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function trimmedNonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRecordedAgentKind(value: unknown): string | null {
  const trimmed = trimmedNonEmpty(value)?.toLowerCase() ?? null;
  if (!trimmed) return null;
  return trimmed === 'claude-code' ? 'cc' : trimmed;
}

function hasRecordedProviderField(record: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(record, 'providerId') && record.providerId !== undefined;
}

function verifiedSingleTurnContextWindowBound(
  rows: readonly PluginSessionMessageRow[],
  sessionContext?: SessionContextWindowRow | null,
): number | undefined {
  if (
    !sessionContext ||
    sessionContext.clearedAt != null ||
    sessionContext.parentSessionId != null ||
    sessionContext.forkedAtMessageId != null ||
    sessionContext.pendingModelChoice != null ||
    sessionContext.hasCustomContextWindowBudget === true
  ) {
    return undefined;
  }
  const configured = sessionContext.contextWindow;
  const runtime = sessionContext.contextWindowRuntime;
  const observed = sessionContext.contextTokens;
  const sessionModel = trimmedNonEmpty(sessionContext.model);
  const sessionAgentKind = normalizeRecordedAgentKind(sessionContext.agentKind);
  const sessionProvider = trimmedNonEmpty(sessionContext.providerId);
  if (
    !sessionModel ||
    !sessionAgentKind ||
    typeof configured !== 'number' ||
    !Number.isSafeInteger(configured) ||
    configured <= 0 ||
    runtime !== configured ||
    typeof observed !== 'number' ||
    !Number.isFinite(observed) ||
    observed < 0 ||
    observed > configured
  ) {
    return undefined;
  }
  let userRow: PluginSessionMessageRow | null = null;
  let userMeta: Record<string, unknown> | null = null;
  let usageRow: PluginSessionMessageRow | null = null;
  let usageMeta: Record<string, unknown> | null = null;
  let usageDetails: Record<string, unknown> | null = null;
  for (const row of rows) {
    if (row.rewindAt != null) return undefined;
    if (row.role === 'agent_switch' || row.role === 'context_rebuild') return undefined;
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (row.agentKind != null) {
      const rowKind = normalizeRecordedAgentKind(row.agentKind);
      if (!rowKind || rowKind !== sessionAgentKind) return undefined;
    }
    const meta = parseMetaObject(row.agentMeta);
    if (meta.contextRebuild != null || meta.modelChange != null) return undefined;
    if (row.role === 'user') {
      if (userRow) return undefined;
      userRow = row;
      userMeta = meta;
      continue;
    }
    const detailsRaw = meta.turnUsageDetails;
    const details = detailsRaw && typeof detailsRaw === 'object' && !Array.isArray(detailsRaw)
      ? (detailsRaw as Record<string, unknown>)
      : null;
    if (!details || turnUsageDetailsTokens(details) <= 0) continue;
    if (usageRow) return undefined;
    usageRow = row;
    usageMeta = meta;
    usageDetails = details;
  }
  if (!usageRow || !usageMeta || !usageDetails || usageDetails.firstUserRound !== true) {
    return undefined;
  }
  const { entries, complete } = extractTurnTokenEntries(usageDetails);
  if (!complete || entries.length !== 1) return undefined;
  const turnModel = trimmedNonEmpty(entries[0]?.model);
  if (!turnModel || turnModel !== sessionModel) return undefined;
  const detailsModel = trimmedNonEmpty(usageDetails.model);
  if (detailsModel && detailsModel !== turnModel) return undefined;
  if (Array.isArray(usageDetails.models)) {
    for (const model of usageDetails.models) {
      const candidate = trimmedNonEmpty(model);
      if (candidate && candidate !== turnModel) return undefined;
    }
  }

  const rawPerModel = Array.isArray(usageDetails.perModelTokens) ? usageDetails.perModelTokens : [];
  const firstRawEntry = rawPerModel.length === 1 && rawPerModel[0] && typeof rawPerModel[0] === 'object' && !Array.isArray(rawPerModel[0])
    ? (rawPerModel[0] as Record<string, unknown>)
    : null;
  const detailsHasProvider = hasRecordedProviderField(usageDetails);
  const entryHasProvider = firstRawEntry !== null && hasRecordedProviderField(firstRawEntry);
  const detailsProvider = trimmedNonEmpty(usageDetails.providerId);
  const entryProvider = firstRawEntry ? trimmedNonEmpty(firstRawEntry.providerId) : null;
  if (detailsHasProvider && entryHasProvider && detailsProvider !== entryProvider) return undefined;
  const turnProvider = detailsHasProvider ? detailsProvider : entryHasProvider ? entryProvider : null;
  if (turnProvider !== sessionProvider) return undefined;

  const anchor = usageMeta.nativeForkAnchor;
  const anchorKind = anchor && typeof anchor === 'object' && !Array.isArray(anchor)
    ? normalizeRecordedAgentKind((anchor as Record<string, unknown>).agentKind)
    : null;
  const execRaw = userMeta?.executionModel;
  const execModelRecord = execRaw && typeof execRaw === 'object' && !Array.isArray(execRaw)
    ? (execRaw as Record<string, unknown>)
    : null;
  if (execModelRecord) {
    const execModel = trimmedNonEmpty(execModelRecord.model);
    if (execModel && execModel !== sessionModel) return undefined;
    if (hasRecordedProviderField(execModelRecord) && trimmedNonEmpty(execModelRecord.providerId) !== sessionProvider) {
      return undefined;
    }
  }
  const execKind = execModelRecord ? normalizeRecordedAgentKind(execModelRecord.agentKind) : null;
  const recordedKinds = [
    normalizeRecordedAgentKind(usageRow.agentKind),
    anchorKind,
    userRow ? normalizeRecordedAgentKind(userRow.agentKind) : null,
    execKind,
  ].filter((kind): kind is string => kind !== null);
  if (recordedKinds.length === 0 || recordedKinds.some(kind => kind !== sessionAgentKind)) {
    return undefined;
  }
  return configured;
}

function referenceMoneyForTurnTokenEntries(
  entries: readonly TurnTokenEntry[],
  registry: ModelRegistry | null | undefined,
  at: Date,
  maxRequestInputTokens?: number,
  requireStandardOnly = false,
): { rows: UsageCostMoney[]; unpriced: boolean } {
  const inputByModel = new Map<string, number>();
  for (const entry of entries) {
    const key = catalogReferenceModelKey(entry.model, registry);
    inputByModel.set(key, (inputByModel.get(key) ?? 0) + entry.input + entry.cacheRead + entry.cacheCreate);
  }
  const rows: UsageCostMoney[] = [];
  let unpriced = false;
  for (const entry of entries) {
    if (entry.input + entry.output + entry.cacheRead + entry.cacheCreate <= 0) continue;
    const key = catalogReferenceModelKey(entry.model, registry);
    const totalModelInput = inputByModel.get(key) ?? 0;
    const aggregateInputTokens = maxRequestInputTokens !== undefined
      ? Math.min(totalModelInput, maxRequestInputTokens)
      : totalModelInput;
    const price = entry.model ? resolveCatalogModelReferencePrice(entry.model, registry, {
      at,
      aggregateInputTokens,
      ...(requireStandardOnly ? { requireStandardOnly: true } : {}),
    }) : undefined;
    if (
      requireStandardOnly &&
      price &&
      entry.cacheCreate > 0 &&
      price.cacheWrite1hPerMtok !== undefined &&
      price.cacheWrite1hPerMtok !== price.cacheWritePerMtok
    ) {
      unpriced = true;
      continue;
    }
    const money = price
      ? computeReferencePriceTokensMoney(price, [entry.input, entry.output, entry.cacheRead, entry.cacheCreate])
      : undefined;
    if (!money) {
      unpriced = true;
      continue;
    }
    rows.push({
      amount: money.amount,
      currency: money.currency,
      approximate: true,
      kind: 'value-estimate',
    });
  }
  return { rows, unpriced };
}

function isAutoAttribution(value: unknown): boolean {
  const model = trimmedNonEmpty(value);
  return model === 'auto' || model?.startsWith('auto/') === true;
}

function fallbackReferenceMoneyForTurnDetails(
  details: Record<string, unknown>,
  registry: ModelRegistry | null | undefined,
  at: Date,
  sessionMaxRequestInputTokens?: number,
  requireStandardOnly = false,
): { rows: UsageCostMoney[]; unpriced: boolean } {
  if (
    details.hasUnpricedUsage === true &&
    (isAutoAttribution(details.model) || (Array.isArray(details.models) && details.models.some(isAutoAttribution)))
  ) {
    return { rows: [], unpriced: true };
  }
  const { entries, complete } = extractTurnTokenEntries(details);
  const resolved = referenceMoneyForTurnTokenEntries(
    entries,
    registry,
    at,
    maxRequestInputTokensFromDetails(details)
      ?? (entries.length === 1 ? sessionMaxRequestInputTokens : undefined),
    requireStandardOnly,
  );
  return { rows: resolved.rows, unpriced: !complete || resolved.unpriced };
}

function activeCatalogXdDiscounts(): Map<string, number> {
  const discounts = new Map<string, number>();
  const xd = getActiveCatalog().providers?.find(provider => provider.id === 'xd');
  if (!xd?.models) return discounts;
  for (const models of Object.values(xd.models)) {
    for (const model of models ?? []) {
      const discount = model.costDiscount;
      if (typeof discount === 'number' && Number.isFinite(discount) && discount > 0 && discount <= 1) {
        discounts.set(model.id, discount);
      }
    }
  }
  return discounts;
}

function lookupGatewayCostDiscount(
  model: string,
  gatewayPricing: ModelPricingCatalog | null | undefined,
  catalogDiscounts: ReadonlyMap<string, number>,
): number | undefined {
  const normalized = model.trim().replace(/\[[^\]]*\]\s*$/, '').trim();
  if (!normalized) return undefined;
  const liveQuote = getModelPriceQuote(gatewayPricing, 'xd', normalized);
  if (liveQuote) {
    const fromPricing = liveQuote.costDiscount;
    return typeof fromPricing === 'number' && Number.isFinite(fromPricing) && fromPricing > 0 && fromPricing < 1
      ? fromPricing
      : undefined;
  }
  for (const candidate of modelPriceQuoteCandidates('xd', normalized)) {
    const discount = catalogDiscounts.get(candidate);
    if (typeof discount === 'number' && Number.isFinite(discount) && discount > 0 && discount < 1) {
      return discount;
    }
  }
  return undefined;
}

function turnModelCount(details: Record<string, unknown> | null): number {
  if (!details) return 0;
  return new Set(extractTurnTokenEntries(details).entries
    .filter(entry => entry.model.trim().length > 0)
    .map(entry => entry.model.trim())).size;
}

function hasUnattributableGatewayRemainder(
  costRows: readonly UsageCostRow[],
  details: Record<string, unknown> | null,
): boolean {
  return turnModelCount(details) > 1 &&
    costRows.some(entry => isGatewayBilling(entry) && entry.money.kind === 'actual-cost' && entry.model.trim().length === 0);
}

function restoreGatewayRowDiscounts(
  costRows: readonly UsageCostRow[],
  details: Record<string, unknown> | null,
  gatewayPricing: ModelPricingCatalog | null | undefined,
  catalogDiscounts: ReadonlyMap<string, number>,
): UsageCostMoney[] {
  const fallbackModel = typeof details?.model === 'string' && turnModelCount(details) <= 1 ? details.model : '';
  return costRows.map(entry => {
    const isGatewayRow = isGatewayBilling(entry);
    if (!isGatewayRow || entry.money.kind !== 'actual-cost') return entry.money;
    const discount = lookupGatewayCostDiscount(entry.model || fallbackModel, gatewayPricing, catalogDiscounts);
    if (discount === undefined) return entry.money;
    return {
      ...entry.money,
      amount: entry.money.amount / (1 - discount),
      approximate: true,
      kind: 'value-estimate' as const,
    };
  });
}

function entryUsesGatewayBilling(
  rawEntry: Record<string, unknown> | undefined,
  details: Record<string, unknown>,
): boolean {
  const hasOwnSource = rawEntry != null && (
    (typeof rawEntry.billingSource === 'string' && rawEntry.billingSource.trim().length > 0) ||
    (typeof rawEntry.providerId === 'string' && rawEntry.providerId.trim().length > 0)
  );
  return hasOwnSource ? isGatewayBilling(rawEntry) : isGatewayBilling(details);
}

function supplementalUncoveredModelMoney(
  costRows: readonly UsageCostRow[],
  details: Record<string, unknown> | null,
  registry: ModelRegistry | null | undefined,
  at: Date,
): { rows: UsageCostMoney[]; unpriced: boolean } {
  if (!details || !Array.isArray(details.perModelTokens) || details.perModelTokens.length === 0 || costRows.length === 0) {
    return { rows: [], unpriced: false };
  }
  if (!costRows.every(entry => entry.model.trim().length > 0)) {
    return { rows: [], unpriced: false };
  }
  const rawPerModel = details.perModelTokens.filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  );
  const { entries, complete } = extractTurnTokenEntries(details);
  const coveredKeys = new Set(costRows.map(entry => catalogReferenceModelKey(entry.model, registry)));
  const uncovered: Array<{ entry: TurnTokenEntry; raw: Record<string, unknown> | undefined }> = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.input + entry.output + entry.cacheRead + entry.cacheCreate <= 0) continue;
    const model = entry.model.trim();
    if (!model || !coveredKeys.has(catalogReferenceModelKey(model, registry))) {
      uncovered.push({ entry, raw: rawPerModel[index] });
    }
  }
  if (uncovered.length === 0) return { rows: [], unpriced: false };
  if (!complete) return { rows: [], unpriced: true };
  const inputByModel = new Map<string, number>();
  for (const { entry } of uncovered) {
    const model = entry.model.trim();
    if (!model) return { rows: [], unpriced: true };
    const key = catalogReferenceModelKey(model, registry);
    inputByModel.set(key, (inputByModel.get(key) ?? 0) + entry.input + entry.cacheRead + entry.cacheCreate);
  }
  const rows: UsageCostMoney[] = [];
  for (const { entry, raw } of uncovered) {
    if (entryUsesGatewayBilling(raw, details)) return { rows: [], unpriced: true };
    const key = catalogReferenceModelKey(entry.model, registry);
    const price = resolveCatalogModelReferencePrice(entry.model, registry, {
      at,
      aggregateInputTokens: inputByModel.get(key) ?? 0,
      requireNoInteractiveVariants: true,
    });
    if (!price) return { rows: [], unpriced: true };
    if (
      entry.cacheCreate > 0 &&
      price.cacheWrite1hPerMtok !== undefined &&
      price.cacheWrite1hPerMtok !== price.cacheWritePerMtok
    ) {
      return { rows: [], unpriced: true };
    }
    const money = computeReferencePriceTokensMoney(price, [
      entry.input,
      entry.output,
      entry.cacheRead,
      entry.cacheCreate,
    ]);
    if (!money) return { rows: [], unpriced: true };
    rows.push({
      amount: money.amount,
      currency: money.currency,
      approximate: true,
      kind: 'value-estimate',
    });
  }
  return { rows, unpriced: false };
}

export function summarizePluginSessionMessages(
  rows: readonly PluginSessionMessageRow[],
  options: {
    registry?: ModelRegistry | null;
    usdToCny?: number;
    gatewayPricing?: ModelPricingCatalog | null;
    sessionContext?: SessionContextWindowRow | null;
  } = {},
): PluginSessionMessageUsageSummary {
  const registry = options.registry !== undefined ? options.registry : getActiveCatalog().modelRegistry;
  const gatewayPricing = options.gatewayPricing;
  const sessionMaxRequestInputTokens = verifiedSingleTurnContextWindowBound(rows, options.sessionContext);
  const catalogDiscounts = activeCatalogXdDiscounts();
  const rate = typeof options.usdToCny === 'number' && Number.isFinite(options.usdToCny) && options.usdToCny > 0
    ? options.usdToCny
    : usdToCnyRate();
  let tokens = 0;
  let usdTotal = 0;
  let pricedRowCount = 0;
  let hasActual = false;
  let hasEstimate = false;
  let hasCny = false;
  let approximate = false;
  let hasUnpricedTurn = false;

  for (const row of rows) {
    if (row.rewindAt != null || (row.role !== 'user' && row.role !== 'assistant')) continue;
    const meta = parseMetaObject(row.agentMeta);
    const detailsRaw = meta.turnUsageDetails;
    const details = detailsRaw && typeof detailsRaw === 'object' && !Array.isArray(detailsRaw)
      ? (detailsRaw as Record<string, unknown>)
      : null;
    const turnTokens = row.role === 'assistant' && details ? turnUsageDetailsTokens(details) : 0;
    if (turnTokens > 0) tokens += turnTokens;

    const costRows = messageUsageCostRows(meta, row.role);
    const at = new Date(row.createdAt);
    let monies: UsageCostMoney[] = costRows.map(entry => entry.money);
    const hasExplicitUnpricedUsage = row.role === 'assistant' && details?.hasUnpricedUsage === true;
    const recordedAgentKind = normalizeRecordedAgentKind(row.agentKind);
    const isClaudeCodeRow = recordedAgentKind === 'cc';
    const isAcpRow = recordedAgentKind === 'acp';
    if (hasExplicitUnpricedUsage && (monies.length > 0 || turnTokens <= 0 || isClaudeCodeRow)) {
      hasUnpricedTurn = true;
    } else if (monies.length === 0 && row.role === 'assistant' && details && turnTokens > 0) {
      const requireStandardOnly = hasExplicitUnpricedUsage && !isAcpRow;
      const fallback = fallbackReferenceMoneyForTurnDetails(
        details,
        registry,
        at,
        requireStandardOnly ? undefined : sessionMaxRequestInputTokens,
        requireStandardOnly,
      );
      monies = fallback.rows;
      if (fallback.unpriced) hasUnpricedTurn = true;
    } else if (row.role === 'assistant' && costRows.length > 0) {
      const hasGatewayRow = isGatewayBilling(details) || costRows.some(entry => isGatewayBilling(entry));
      if (hasGatewayRow) monies = restoreGatewayRowDiscounts(costRows, details, gatewayPricing, catalogDiscounts);
      const supplemental = supplementalUncoveredModelMoney(costRows, details, registry, at);
      if (supplemental.rows.length > 0) monies = [...monies, ...supplemental.rows];
      if (supplemental.unpriced || hasUnattributableGatewayRemainder(costRows, details)) hasUnpricedTurn = true;
    }

    for (const money of monies) {
      if (money.currency === 'USD') {
        usdTotal += money.amount;
      } else if (money.currency === 'CNY') {
        usdTotal += money.amount / rate;
        hasCny = true;
        approximate = true;
      } else {
        continue;
      }
      pricedRowCount++;
      if (money.kind === 'value-estimate') hasEstimate = true;
      else hasActual = true;
      if (money.approximate || money.kind === 'value-estimate') approximate = true;
    }
  }

  return {
    tokens,
    usdTotal,
    pricedRowCount,
    hasActual,
    hasEstimate,
    hasCny,
    approximate,
    hasUnpricedTurn,
  };
}

function roundUsd(amount: number): number {
  return Number(amount.toFixed(6));
}

export function resolvePluginSessionCostUsage(
  sessionRow: SessionCostRow | null | undefined,
  messageSummary: PluginSessionMessageUsageSummary | null | undefined,
  usdToCny = usdToCnyRate(),
): PluginSessionCostUsage {
  if (messageSummary?.hasUnpricedTurn) {
    return {
      costUSD: null,
      approximate: false,
      costBasis: 'unknown',
      reason: 'Session contains unpriced model usage',
    };
  }
  const rowAmount =
    sessionRow && typeof sessionRow.totalCostAmount === 'number' && Number.isFinite(sessionRow.totalCostAmount) && sessionRow.totalCostAmount > 0
      ? sessionRow.totalCostAmount
      : 0;
  if (messageSummary && messageSummary.pricedRowCount > 0) {
    const preferRowAmount =
      !messageSummary.hasEstimate &&
      !messageSummary.hasCny &&
      sessionRow?.totalCostCurrency === 'USD' &&
      rowAmount > messageSummary.usdTotal;
    const costUSD = roundUsd(preferRowAmount ? rowAmount : messageSummary.usdTotal);
    const approximate =
      messageSummary.approximate ||
      messageSummary.hasEstimate ||
      messageSummary.hasCny ||
      Boolean(sessionRow?.totalCostIsApproximate);
    const costBasis: PluginSessionCostBasis =
      messageSummary.hasActual && messageSummary.hasEstimate
        ? 'mixed'
        : messageSummary.hasEstimate
          ? 'reference'
          : 'actual';
    return { costUSD, approximate, costBasis, reason: null };
  }
  if (rowAmount > 0) {
    if (sessionRow?.totalCostCurrency === 'USD') {
      const approximate = Boolean(sessionRow.totalCostIsApproximate);
      return {
        costUSD: roundUsd(rowAmount),
        approximate,
        costBasis: approximate ? 'reference' : 'actual',
        reason: null,
      };
    }
    if (sessionRow?.totalCostCurrency === 'CNY' && Number.isFinite(usdToCny) && usdToCny > 0) {
      return {
        costUSD: roundUsd(rowAmount / usdToCny),
        approximate: true,
        costBasis: 'actual',
        reason: null,
      };
    }
  }
  return {
    costUSD: null,
    approximate: false,
    costBasis: 'unknown',
    reason: 'No confirmed or reference USD cost available',
  };
}

async function readPluginSessionDailyTokens(
  db: CurrentDbClientSnapshot['client']['drizzle'],
  sessionIds: readonly string[],
): Promise<Map<string, number>> {
  const uniqueIds = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      sessionId: dailySessionUsage.sessionId,
      tokens: sql<number>`COALESCE(SUM(${dailySessionUsage.tokens}), 0)`,
    })
    .from(dailySessionUsage)
    .where(inArray(dailySessionUsage.sessionId, uniqueIds))
    .groupBy(dailySessionUsage.sessionId);
  const totals = new Map<string, number>();
  for (const entry of rows) {
    const tokens = Number(entry.tokens);
    if (Number.isFinite(tokens) && tokens > 0) totals.set(entry.sessionId, tokens);
  }
  return totals;
}

async function readPluginSessionMessageRows(
  db: CurrentDbClientSnapshot['client']['drizzle'],
  sessionIds: readonly string[],
): Promise<Map<string, PluginSessionMessageRow[]>> {
  const uniqueIds = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const grouped = new Map<string, PluginSessionMessageRow[]>();
  if (uniqueIds.length === 0) return grouped;
  const rows = await db
    .select({
      sessionId: messages.sessionId,
      role: messages.role,
      createdAt: messages.createdAt,
      agentMeta: messages.agentMeta,
      agentKind: messages.agentKind,
      rewindAt: messages.rewindAt,
    })
    .from(messages)
    .where(and(
      inArray(messages.sessionId, uniqueIds),
      inArray(messages.role, ['user', 'assistant', 'agent_switch', 'context_rebuild']),
    ));
  if (!Array.isArray(rows)) return grouped;
  for (const row of rows) {
    const bucket = grouped.get(row.sessionId) ?? [];
    bucket.push(row);
    grouped.set(row.sessionId, bucket);
  }
  return grouped;
}

function readCustomContextWindowBudgetFlag(
  check: ((sessionId: string) => boolean) | undefined,
  sessionId: string,
): boolean {
  if (!check) return false;
  try {
    return check(sessionId) === true;
  } catch {
    return true;
  }
}

export function resolvePluginSessionTokenUsage(
  sessionTotalTokens: number | null | undefined,
  dailySessionTokens: number | null | undefined,
  messageTurnTokens?: number | null | undefined,
): number | null {
  const recorded = typeof sessionTotalTokens === 'number' && Number.isFinite(sessionTotalTokens) && sessionTotalTokens > 0
    ? sessionTotalTokens : 0;
  const daily = typeof dailySessionTokens === 'number' && Number.isFinite(dailySessionTokens) && dailySessionTokens > 0
    ? dailySessionTokens : 0;
  const fromMessages = typeof messageTurnTokens === 'number' && Number.isFinite(messageTurnTokens) && messageTurnTokens > 0
    ? messageTurnTokens : 0;
  const best = Math.max(recorded, daily, fromMessages);
  if (best > 0) return best;
  return typeof sessionTotalTokens === 'number' && Number.isFinite(sessionTotalTokens) ? sessionTotalTokens : null;
}

export async function getPluginTaskTeam<Workspace extends WorkspaceView>(
  pluginId: string,
  taskId: string,
  deps: PluginTaskTeamDeps<Workspace>,
) {
  const snapshot = deps.getCurrentDbClientSnapshot();
  if (!snapshot) throw new PluginTaskError('HOST_NOT_READY', 'Task storage unavailable', true);
  const assertAccountCurrent = () => {
    if (snapshot !== deps.getCurrentDbClientSnapshot()) throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
  };
  await deps.getTask(pluginId, taskId);
  await deps.inputQueue.ensureQueueRestored(taskId);
  if (!deps.inputQueue.isQueueRestored(taskId)) throw new PluginTaskError('HOST_NOT_READY', 'Task input queue is unavailable', true);
  assertAccountCurrent();
  await deps.getTask(pluginId, taskId);
  const team = await deps.readWorkspace(taskId);
  if (!team.ok) throw new PluginTaskError('HOST_NOT_READY', 'Collaboration state unavailable', true);
  const db = snapshot.client.drizzle;
  const sessionIds = [taskId, ...team.workers.map((worker) => worker.session_id)];
  const [dailyTokensBySession, messageRowsBySession, gatewayPricing] = await Promise.all([
    readPluginSessionDailyTokens(db, sessionIds),
    readPluginSessionMessageRows(db, sessionIds),
    Promise.resolve(deps.readGatewayPricing?.()).catch(() => null),
  ]);
  const workers = (await Promise.all(team.workers.map(async (worker) => {
    const { row, completedAt, failedAt, status } = await deps.readWorkerCompletion(snapshot, worker.session_id, worker.status);
    if (row?.status === 'deleted') return null;
    const isArchived = worker.archived === true || row?.status === 'archived';
    const [firstInput] = await db.select({ at: messages.createdAt }).from(messages)
      .where(and(eq(messages.sessionId, worker.session_id), eq(messages.role, 'user'), isNull(messages.rewindAt)))
      .orderBy(asc(messages.createdAt)).limit(1);
    const [firstActivity] = await db.select({ at: messages.createdAt }).from(messages)
      .where(and(eq(messages.sessionId, worker.session_id), inArray(messages.role, ['assistant', 'thinking', 'tool_use']),
        gte(messages.createdAt, firstInput?.at ?? row?.createdAt ?? 0), isNull(messages.rewindAt)))
      .orderBy(asc(messages.createdAt)).limit(1);
    const msgSummary = summarizePluginSessionMessages(
      messageRowsBySession.get(worker.session_id) ?? [],
      {
        gatewayPricing,
        sessionContext: row
          ? {
              ...row,
              hasCustomContextWindowBudget: readCustomContextWindowBudgetFlag(
                deps.hasCustomContextWindowBudget,
                worker.session_id,
              ),
            }
          : row,
      },
    );
    const cost = resolvePluginSessionCostUsage(row, msgSummary);
    return {
      ...worker,
      ...(isArchived ? { archived: true } : {}),
      acceptedAt: firstInput?.at,
      startedAt: firstActivity?.at,
      timingBasis: 'host-message-window',
      createdAt: row?.createdAt,
      lastTurnStartedAt: row?.activeTurnStartedAt,
      lastTurnEndedAt: row?.lastTurnEndedAt,
      waitingForUser: isArchived ? false : !!deps.getSession(worker.session_id)?.getTurnControlSnapshot().pendingInteractionCount,
      usage: {
        scope: 'session-total',
        tokens: resolvePluginSessionTokenUsage(
          row?.totalTokenUsage,
          dailyTokensBySession.get(worker.session_id),
          msgSummary.tokens,
        ),
        costUSD: cost.costUSD,
        approximate: cost.approximate,
        costBasis: cost.costBasis,
        reason: cost.reason,
      },
      status,
      permissionMode: row?.permissionMode,
      providerId: row?.providerId,
      fastMode: row?.fastMode,
      completedAt,
      ...(failedAt !== undefined ? { failedAt } : {}),
    };
  }))).filter((worker): worker is NonNullable<typeof worker> => worker !== null);
  assertAccountCurrent();
  await deps.getTask(pluginId, taskId);
  const [leadRow] = await db.select({
    totalTokenUsage: sessions.totalTokenUsage,
    totalCostCurrency: sessions.totalCostCurrency,
    totalCostAmount: sessions.totalCostAmount,
    totalCostIsApproximate: sessions.totalCostIsApproximate,
    contextWindow: sessions.contextWindow,
    contextWindowRuntime: sessions.contextWindowRuntime,
    contextTokens: sessions.contextTokens,
    clearedAt: sessions.clearedAt,
    model: sessions.model,
    providerId: sessions.providerId,
    agentKind: sessions.agentKind,
    parentSessionId: sessions.parentSessionId,
    forkedAtMessageId: sessions.forkedAtMessageId,
    pendingModelChoice: sessions.pendingModelChoice,
  }).from(sessions).where(eq(sessions.id, taskId)).limit(1);
  const leadSummary = summarizePluginSessionMessages(
    messageRowsBySession.get(taskId) ?? [],
    {
      gatewayPricing,
      sessionContext: leadRow
        ? {
            ...leadRow,
            hasCustomContextWindowBudget: readCustomContextWindowBudgetFlag(
              deps.hasCustomContextWindowBudget,
              taskId,
            ),
          }
        : leadRow,
    },
  );
  const leadCost = resolvePluginSessionCostUsage(leadRow, leadSummary);
  const activeWorkerCount = workers.filter((worker) => worker.archived !== true).length;
  const isActiveWorkflow =
    team.workflow != null &&
    team.workflow.status !== 'completed' &&
    team.workflow.status !== 'cancelled' &&
    team.workflow.status !== 'failed';
  const reservations = team.workflow && isActiveWorkflow ? await db.select({ id: orcaWorkerCreationReservations.id }).from(orcaWorkerCreationReservations)
    .where(and(eq(orcaWorkerCreationReservations.teamId, team.workflow.workflow_id), gte(orcaWorkerCreationReservations.expiresAt, Date.now()))) : [];
  assertAccountCurrent();
  await deps.getTask(pluginId, taskId);
  const live = deps.getSession(taskId);
  return {
    ...team,
    ...('worker_count' in team ? { worker_count: activeWorkerCount } : {}),
    capacity: { ...deps.readCapacity(activeWorkerCount + reservations.length), advisory: true },
    coordinatorUsage: {
      scope: 'session-total',
      tokens: resolvePluginSessionTokenUsage(
        leadRow?.totalTokenUsage,
        dailyTokensBySession.get(taskId),
        leadSummary.tokens,
      ),
      costUSD: leadCost.costUSD,
      approximate: leadCost.approximate,
      costBasis: leadCost.costBasis,
    },
    workers,
    waitingForUser: !!live && live.getTurnControlSnapshot().pendingInteractionCount > 0,
    leadWorking: (!!live && (live.isTurnRunning() || live.getTurnControlSnapshot().pendingInteractionCount > 0)) ||
      deps.inputQueue.getQueueControlSnapshot(taskId).pendingQueue.length > 0,
  };
}

export async function assertPluginTeamPlanUnstarted(
  taskId: string,
  deps: {
    client: DbClient;
    assertCurrent(): void;
    drainPersistQueue(taskId: string): Promise<void>;
    now?: () => number;
  },
): Promise<void> {
  deps.assertCurrent();
  await deps.drainPersistQueue(taskId);
  deps.assertCurrent();
  const [input] = await deps.client.drizzle
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.sessionId, taskId), eq(messages.role, 'user')))
    .limit(1);
  const [task] = await deps.client.drizzle
    .select({ startedAt: sessions.activeTurnStartedAt, endedAt: sessions.lastTurnEndedAt })
    .from(sessions)
    .where(eq(sessions.id, taskId))
    .limit(1);
  deps.assertCurrent();
  if (input || task?.startedAt != null || task?.endedAt != null) {
    throw new PluginTaskError('TASK_BUSY', 'Register the team plan before sending input');
  }
  const workers = await deps.client.drizzle
    .select({ id: orcaWorkers.id })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
    .where(eq(orcaTeams.leadSessionId, taskId))
    .limit(1);
  const now = (deps.now ?? Date.now)();
  const reservations = await deps.client.drizzle
    .select({ id: orcaWorkerCreationReservations.id })
    .from(orcaWorkerCreationReservations)
    .innerJoin(orcaTeams, eq(orcaWorkerCreationReservations.teamId, orcaTeams.id))
    .where(and(eq(orcaTeams.leadSessionId, taskId), gte(orcaWorkerCreationReservations.expiresAt, now)))
    .limit(1);
  deps.assertCurrent();
  if (workers.length || reservations.length) {
    throw new PluginTaskError('TASK_BUSY', 'Register the team plan before creating Workers');
  }
}

export function assertPluginTaskWorkerAuthorized(params: {
  authorized: boolean;
  configuredPermissionMode?: string | null;
  task: { status: string; permissionMode?: string; planModeEnabled?: boolean };
}): void {
  const { authorized, configuredPermissionMode, task } = params;
  if (task.status !== 'active') {
    throw new PluginTaskError('TASK_BUSY', 'Archived tasks cannot create Workers');
  }
  const mode = task.permissionMode;
  if (
    !authorized
    || task.planModeEnabled
    || (mode !== 'auto' && mode !== 'bypassPermissions')
    || (configuredPermissionMode !== undefined && configuredPermissionMode !== null
      && !isPluginTaskPermissionAllowed(mode, configuredPermissionMode))
  ) {
    throw new PluginTaskError('PERMISSION_DENIED', 'Authorize Auto or Full access for the plugin coordinator before creating Workers');
  }
}

export async function readPluginWorkerCompletionFromDb(
  deps: {
    getCurrentDbClientSnapshot(): CurrentDbClientSnapshot | null;
    getWorkerFlowStatus(sessionId: string): Promise<{
      isWorking: boolean;
      willQueue: boolean;
      queuedCount: number;
      queuePaused: boolean;
    }>;
  },
  epoch: CurrentDbClientSnapshot,
  sessionId: string,
  status: string,
) {
  const [row] = await epoch.client.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  const safeMeta = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} ELSE '{}' END`;
  const [anchor] = await epoch.client.drizzle
    .select({
      role: messages.role,
      createdAt: messages.createdAt,
      agentMeta: messages.agentMeta,
      content: messages.content,
      rowid: sql<number>`rowid`,
    })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      inArray(messages.role, ['user', 'assistant']),
      sql`json_extract(${safeMeta}, '$.parentUuid') IS NULL`,
    ))
    .orderBy(desc(messages.createdAt), desc(sql`rowid`))
    .limit(1);
  const [taskInput] = anchor
    ? await epoch.client.drizzle
        .select({ createdAt: messages.createdAt, content: messages.content })
        .from(messages)
        .where(and(
          eq(messages.sessionId, sessionId),
          isNull(messages.rewindAt),
          eq(messages.role, 'user'),
          sql`json_extract(${safeMeta}, '$.parentUuid') IS NULL`,
          sql`COALESCE(json_extract(${safeMeta}, '$.autoResume'), 0) != 1`,
          sql`${messages.createdAt} > ${row?.clearedAt ?? 0}`,
          sql`(${messages.createdAt} < ${anchor.createdAt} OR (${messages.createdAt} = ${anchor.createdAt} AND rowid < ${anchor.rowid}))`,
        ))
        .orderBy(desc(messages.createdAt), desc(sql`rowid`))
        .limit(1)
    : [];
  const [errorAnchor] = ['error', 'done', 'idle'].includes(status) || row?.status === 'archived'
    ? await epoch.client.drizzle
        .select({
          createdAt: messages.createdAt,
          agentMeta: messages.agentMeta,
          content: messages.content,
          rowid: sql<number>`rowid`,
        })
        .from(messages)
        .where(and(
          eq(messages.sessionId, sessionId),
          isNull(messages.rewindAt),
          eq(messages.role, 'error'),
          sql`json_extract(${safeMeta}, '$.parentUuid') IS NULL`,
        ))
        .orderBy(desc(messages.createdAt), desc(sql`rowid`))
        .limit(1)
    : [];
  const flow = row?.status === 'archived'
    ? { isWorking: false, willQueue: false, queuedCount: 0, queuePaused: false }
    : await deps.getWorkerFlowStatus(sessionId);
  if (epoch !== deps.getCurrentDbClientSnapshot()) {
    throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
  }
  const evidence = {
    status,
    working: flow.isWorking,
    queued: flow.queuedCount,
    paused: flow.queuePaused,
    startedAt: row?.activeTurnStartedAt ?? null,
    endedAt: row?.lastTurnEndedAt ?? null,
    clearedAt: row?.clearedAt,
    anchor,
    errorAnchor,
    taskInput,
  };
  const completedAt = pluginWorkerCompletedAt(evidence);
  const failedAt = completedAt === null ? pluginWorkerFailedAt(evidence) : null;
  return {
    row,
    completedAt,
    failedAt,
    status: completedAt !== null ? 'done' : failedAt !== null ? 'error' : status === 'done' ? 'idle' : status,
  };
}
