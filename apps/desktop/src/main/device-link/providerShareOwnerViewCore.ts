import { MAX_FRAME_BYTES, parseProviderSharePeer, type ProviderShareOwned } from '@cindy/device-link';
import type { AgentKind } from '@cindy/model-providers';
import {
  type ProviderShareCommand,
  type ProviderShareMemberView,
  type ProviderShareModelUsageView,
  type ProviderShareMoney,
  type ProviderShareOwnerState,
  type ProviderShareUsageRange,
  type ProviderOwnUsageView,
  type ProviderPartyUsageView,
  type ProviderUsageDayView,
  type ProviderUsageHistoryView,
} from '../../shared/providerShare.js';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { catalogModelReferencePriceQuote, getModelPriceQuote } from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote, ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { requiredText } from './providerShareManagementRuntimeCore.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import type { ProviderPartyUsage, ProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';
import type { getReferenceModelPricing, ModelPriceOverridesSnapshot } from '../usage/referenceModelPricingCore.js';
import { computePriceQuoteTurnMoney, isOfficialAnthropicProviderConnection, normalizeModelIdForPricing } from '../usage/turnCostCalculator.js';
import type { ProviderShareMemberTokenLimitStatus } from '../../shared/providerShareBudget.js';
import type { ProviderShareReshareRecord } from './providerShareReshare.js';
import { providerUsageLocalDay, type ProviderShareUsageStore } from './providerShareUsageStore.js';

const log = createLogger('provider-share');

export const PROVIDER_SHARE_OWNER_VIEW_ACTIONS = ['owned', 'shared-provider-ids', 'own-usage', 'usage-history'] as const;

export type ProviderShareOwnerViewCommand = Extract<ProviderShareCommand, { action: typeof PROVIDER_SHARE_OWNER_VIEW_ACTIONS[number] }>;

export function isProviderShareOwnerViewAction(action: unknown): action is ProviderShareOwnerViewCommand['action'] {
  return (PROVIDER_SHARE_OWNER_VIEW_ACTIONS as readonly unknown[]).includes(action);
}

function usageRange(range: unknown): ProviderShareUsageRange {
  if (range !== '7d' && range !== 'month' && range !== 'all') throwIpcError('INVALID_PARAMS', 'Invalid range');
  return range;
}

export function parseProviderShareOwnerViewCommand(value: Readonly<Record<string, unknown>>): ProviderShareOwnerViewCommand {
  switch (value.action) {
    case 'shared-provider-ids':
      return { action: value.action };
    case 'owned':
      if (value.includeUsage !== undefined && typeof value.includeUsage !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid owned usage scope');
      return { action: 'owned', range: usageRange(value.range),
        ...(value.includeUsage !== undefined ? { includeUsage: value.includeUsage } : {}) };
    case 'own-usage':
      return { action: 'own-usage', providerId: requiredText(value.providerId, 'providerId'), range: usageRange(value.range) };
    case 'usage-history':
      return { action: 'usage-history', providerId: requiredText(value.providerId, 'providerId') };
    default:
      throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

export interface ProviderShareUsagePricing {
  gateway(): Promise<ModelPricingCatalog | null>;
  reference: typeof getReferenceModelPricing;
  overrides(): ModelPriceOverridesSnapshot;
}

export interface ProviderShareOwnerViewSources {
  running(): boolean;
  ownedShares(): readonly ProviderShareOwned[];
  usageStore(): ProviderShareUsageStore | null;
  partyUsage(): ProviderPartyUsageStore;
  reshares(): readonly ProviderShareReshareRecord[];
  memberNotes(): Record<string, string>;
  activeControllers(): Iterable<string>;
  memberTokenLimit(providerId: string, memberId: string): ProviderShareMemberTokenLimitStatus | null | undefined;
  quietRequestIds(): NonNullable<ProviderShareOwnerState['quietRequestIds']>;
  watchedRequests(): NonNullable<ProviderShareOwnerState['watchedRequests']>;
  deviceName(deviceId: string): string | null;
  readonly pricing: ProviderShareUsagePricing;
}

type ProviderShareUsageEstimateRow = Omit<ProviderShareModelUsageView, 'amount'> & { sdkCostUsd: number; day?: string };

function perTurnAverageMoney(row: ProviderShareUsageEstimateRow, price: ModelPriceQuote | undefined) {
  const turns = row.turns > 1 ? row.turns : 1;
  const money = computePriceQuoteTurnMoney({
    inputTokens: row.inputTokens / turns,
    outputTokens: row.outputTokens / turns,
    cacheReadTokens: row.cacheReadTokens / turns,
    cacheCreateTokens: row.cacheCreateTokens / turns,
  }, price);
  return money && { amount: money.amount * turns, currency: money.currency };
}

function createUsageEstimator(pricingSource: ProviderShareUsagePricing) {
  let gatewayPricing: Promise<ModelPricingCatalog | null> | undefined;
  let overrides: ModelPriceOverridesSnapshot | undefined;
  const referencePricing = new Map<string, ReturnType<typeof getReferenceModelPricing>>();
  let catalogProviders: ReturnType<typeof getActiveCatalog>['providers'] | undefined;
  let modelRegistry: ReturnType<typeof getActiveCatalog>['modelRegistry'] | undefined;
  const getCatalogProvider = (providerId: string | null) => {
    if (!providerId) return undefined;
    catalogProviders ??= getActiveCatalog().providers;
    return catalogProviders.find((item) => item.id === providerId);
  };
  const isOpaqueRow = (
    providerId: string | null,
    agent: AgentKind | undefined,
    model: string,
  ): boolean => {
    if (!providerId || providerId === 'xd') return false;
    const provider = getCatalogProvider(providerId);
    if (isOfficialAnthropicProviderConnection(providerId, provider, agent, model)) return false;
    if (!provider?.models) return false;
    const agents = agent ? [agent] : (Object.keys(provider.models) as AgentKind[]);
    return agents.some((candidateAgent) =>
      (provider.models[candidateAgent] ?? []).some(
        (entry) =>
          (entry.opaqueModelId === true || entry.discoveredSource?.kind === 'magpie') &&
          normalizeModelIdForPricing(entry.id) === model,
      ),
    );
  };
  const referenceCatalog = (day: string | undefined) => {
    const key = day ?? '';
    let pricing = referencePricing.get(key);
    if (!pricing) {
      overrides ??= pricingSource.overrides();
      pricing = pricingSource.reference({ at: day, overrides });
      referencePricing.set(key, pricing);
    }
    return pricing;
  };
  return async (row: ProviderShareUsageEstimateRow): Promise<ProviderShareMoney | null> => {
    const sdkMoney: ProviderShareMoney | null = row.sdkCostUsd > 0 ? { amount: row.sdkCostUsd, currency: 'USD' } : null;
    const agent = row.kind === 'claude-code' || row.kind === 'codex' || row.kind === 'pi' ? row.kind : undefined;
    const model = normalizeModelIdForPricing(row.model);
    const provider = getCatalogProvider(row.providerId);
    const isOfficialAnthropic = isOfficialAnthropicProviderConnection(
      row.providerId,
      provider,
      agent,
      model,
    );
    if (isOfficialAnthropic && sdkMoney) {
      overrides ??= pricingSource.overrides();
      const hasAnthropicOverride = Object.values(overrides).some(
        (entry) => entry?.providerId === row.providerId,
      );
      if (!hasAnthropicOverride) return sdkMoney;
    }
    const hasTokenDeltas =
      row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens > 0;
    if (!hasTokenDeltas) {
      if (sdkMoney && isOpaqueRow(row.providerId, agent, model)) return null;
      return sdkMoney;
    }
    const isNativePluginEngineRow =
      row.kind === 'acp'
      && pluginEngineKeyFromProviderId(row.providerId) !== null
      && pluginEngineHostProviderIdFromProviderId(row.providerId) === null;
    try {
      const pricing = row.providerId === 'xd'
        ? await (gatewayPricing ??= pricingSource.gateway())
        : referenceCatalog(row.day);
      let price = getModelPriceQuote(pricing, row.providerId, model, agent);
      if (!price && isNativePluginEngineRow && row.providerId) {
        modelRegistry ??= getActiveCatalog().modelRegistry;
        price = catalogModelReferencePriceQuote(row.providerId, model, modelRegistry, { at: row.day });
      }
      if (!sdkMoney || !isOfficialAnthropic || price?.source === 'user-override') {
        const money = perTurnAverageMoney(row, price);
        if (money) return money;
      }
    } catch (error) {
      log.warn('provider share usage estimate failed', { error: String(error) });
    }
    if (sdkMoney && isOpaqueRow(row.providerId, agent, model)) return null;
    return sdkMoney;
  };
}

const USAGE_HISTORY_MAX_ROWS = 5_000;
const USAGE_HISTORY_FRAME_SAFETY_BYTES = 1_024;
const USAGE_HISTORY_MAX_BYTES = MAX_FRAME_BYTES - USAGE_HISTORY_FRAME_SAFETY_BYTES;

type UsageHistoryRowRef =
  | { group: 'self'; row: number; day: string; order: number }
  | { group: 'relay'; party: number; row: number; day: string; order: number }
  | { group: 'member'; party: number; row: number; day: string; order: number };

export function trimProviderUsageHistory(history: ProviderUsageHistoryView): ProviderUsageHistoryView {
  const refs: UsageHistoryRowRef[] = [];
  let order = 0;
  history.self.days.forEach((row, index) => refs.push({ group: 'self', row: index, day: row.day, order: order++ }));
  history.relays.forEach((party, partyIndex) => {
    party.days.forEach((row, rowIndex) => refs.push({ group: 'relay', party: partyIndex, row: rowIndex, day: row.day, order: order++ }));
  });
  history.members.forEach((party, partyIndex) => {
    party.days.forEach((row, rowIndex) => refs.push({ group: 'member', party: partyIndex, row: rowIndex, day: row.day, order: order++ }));
  });
  refs.sort((a, b) => b.day.localeCompare(a.day) || a.order - b.order);

  const materialize = (count: number): ProviderUsageHistoryView => {
    const kept = refs.slice(0, count);
    const selfRows = new Set(kept.filter((ref) => ref.group === 'self').map((ref) => ref.row));
    const relayRows = new Map<number, Set<number>>();
    const memberRows = new Map<number, Set<number>>();
    for (const ref of kept) {
      if (ref.group === 'relay') {
        const rows = relayRows.get(ref.party) ?? new Set<number>();
        rows.add(ref.row);
        relayRows.set(ref.party, rows);
      } else if (ref.group === 'member') {
        const rows = memberRows.get(ref.party) ?? new Set<number>();
        rows.add(ref.row);
        memberRows.set(ref.party, rows);
      }
    }
    const truncated = count < refs.length;
    const coverageStart = truncated && kept.length > 0
      ? kept.reduce((day, ref) => day < ref.day ? day : ref.day, kept[0]!.day)
      : history.coverageStart;
    return {
      ...history,
      coverageStart,
      self: { ...history.self, days: history.self.days.filter((_, index) => selfRows.has(index)) },
      relays: history.relays.map((party, partyIndex) => ({
        ...party,
        days: party.days.filter((_, rowIndex) => relayRows.get(partyIndex)?.has(rowIndex) ?? false),
      })),
      members: history.members.map((party, partyIndex) => ({
        ...party,
        days: party.days.filter((_, rowIndex) => memberRows.get(partyIndex)?.has(rowIndex) ?? false),
      })),
    };
  };

  const fits = (count: number): boolean => Buffer.byteLength(JSON.stringify(materialize(count)), 'utf8') <= USAGE_HISTORY_MAX_BYTES;
  let count = Math.min(refs.length, USAGE_HISTORY_MAX_ROWS);
  if (!fits(count)) {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle - 1;
    }
    count = low;
  }
  return materialize(count);
}

export function createProviderShareOwnerViews(sources: ProviderShareOwnerViewSources) {
async function ownerState(range: ProviderShareUsageRange, includeUsage = true): Promise<ProviderShareOwnerState> {
  const scope = includeUsage ? {} : { includeUsage: false as const };
  if (!sources.running()) return { ready: false, ...scope, shares: [] };
  const estimate = includeUsage ? createUsageEstimator(sources.pricing) : null;
  const shares = sources.ownedShares();
  const usageStore = includeUsage ? sources.usageStore() : null;
  if (usageStore) await usageStore.preload?.();
  const usage = usageStore ? usageStore.query(new Set(shares.map((share) => share.shareId)), range) : [];
  const reshares = sources.reshares();
  const notes = sources.memberNotes();
  const runningTasks = new Map<string, number>();
  for (const controller of sources.activeControllers()) {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest') continue;
    const key = `${peer.shareId}\u0000${peer.memberId}`;
    runningTasks.set(key, (runningTasks.get(key) ?? 0) + 1);
  }
  return {
    ready: true,
    ...scope,
    shares: await Promise.all(shares.map(async (share) => ({
      shareId: share.shareId,
      providerId: share.providerId,
      providerLabel: share.providerLabel,
      createdAt: share.createdAt,
      requests: share.requests,
      ...(share.links !== undefined ? { links: share.links } : {}),
      members: await Promise.all(share.members.map(async (member): Promise<ProviderShareMemberView> => {
        const record = usage.find((item) => item.shareId === share.shareId && item.memberId === member.memberId);
        const tokenLimit = sources.memberTokenLimit(share.providerId, member.memberId);
        return {
          ...member,
          note: notes[member.memberId] ?? null,
          ...(tokenLimit ? { tokenLimit } : {}),
          lastUsedAt: record?.lastUsedAt ?? null,
          runningTasks: runningTasks.get(`${share.shareId}\u0000${member.memberId}`) ?? 0,
          reshares: reshares
            .filter((item) => item.shareId === share.shareId && item.memberId === member.memberId)
            .map((item) => ({
              id: item.id,
              name: item.name,
              avatarUrl: item.avatar,
              state: item.state,
              requestedAt: item.requestedAt,
              decidedAt: item.decidedAt ?? null,
            })),
          models: await Promise.all((record?.models ?? []).map(async (model) => ({
            kind: model.kind,
            providerId: model.providerId,
            memberKey: model.memberKey,
            model: model.model,
            turns: model.turns,
            inputTokens: model.inputTokens,
            outputTokens: model.outputTokens,
            cacheReadTokens: model.cacheReadTokens,
            cacheCreateTokens: model.cacheCreateTokens,
            amount: estimate ? await estimate(model) : null,
          }))),
        };
      })),
    }))),
    quietRequestIds: sources.quietRequestIds(),
    watchedRequests: sources.watchedRequests(),
  };
}

async function ownUsage(providerId: string, range: ProviderShareUsageRange): Promise<ProviderOwnUsageView> {
  const estimate = createUsageEstimator(sources.pricing);
  const { local, devices, relays } = sources.partyUsage().query(providerId, range);
  const view = async (party: ProviderPartyUsage): Promise<ProviderPartyUsageView> => ({
    deviceId: party.deviceId,
    deviceName: party.deviceId ? sources.deviceName(party.deviceId) : null,
    lastUsedAt: party.lastUsedAt,
    models: await Promise.all(party.models.map(async (model) => ({
      kind: model.kind,
      providerId,
      memberKey: model.memberKey,
      model: model.model,
      turns: model.turns,
      inputTokens: model.inputTokens,
      outputTokens: model.outputTokens,
      cacheReadTokens: model.cacheReadTokens,
      cacheCreateTokens: model.cacheCreateTokens,
      amount: await estimate({ ...model, providerId }),
    }))),
  });
  return {
    providerId,
    local: local ? await view(local) : null,
    devices: await Promise.all(devices.map(view)),
    relays: await Promise.all(relays.map(view)),
  };
}

function usageHistory(providerId: string) {
  return readProviderShareUsageHistory(sources, providerId);
}

function sharedProviderIds() {
  const ready = sources.running();
  return {
    ready,
    providerIds: ready ? [...new Set(sources.ownedShares().filter(share => share.members.length > 0).map(share => share.providerId))] : [],
  };
}

return { ownerState, ownUsage, usageHistory, sharedProviderIds };
}

export async function readProviderShareUsageHistory(
  sources: Pick<ProviderShareOwnerViewSources, 'pricing' | 'partyUsage' | 'running' | 'ownedShares' | 'usageStore' | 'deviceName'>,
  providerId: string,
): Promise<ProviderUsageHistoryView> {
  const estimate = createUsageEstimator(sources.pricing);
  const own = sources.partyUsage().history(providerId);
  const shares = sources.running() ? sources.ownedShares().filter((share) => share.providerId === providerId) : [];
  const memberKeys = new Set(shares.flatMap((share) => share.members.map((member) => JSON.stringify([share.shareId, member.memberId]))));
  const usageStore = sources.usageStore();
  if (usageStore) await usageStore.preload?.();
  const members = usageStore?.history(new Set(shares.map((share) => share.shareId)), {
    maxRows: USAGE_HISTORY_MAX_ROWS + 1,
    memberKeys,
  }) ?? [];
  const history = trimProviderUsageHistory({
    providerId,
    todayKey: providerUsageLocalDay(Date.now()),
    coverageStart: null,
    self: {
      ...own.self,
      days: own.self.days.map((row) => ({ ...row, providerId, amount: null })),
    },
    relays: own.relays.map((relay) => ({
      ...relay,
      deviceName: sources.deviceName(relay.deviceId),
      days: relay.days.map((row) => ({ ...row, providerId, amount: null })),
    })),
    members: members.map((member) => ({
      ...member,
      days: member.days.map((row) => ({ ...row, amount: null })),
    })),
  });

  const days = async (
    rows: ReadonlyArray<ProviderUsageDayView & { sdkCostUsd?: number }>,
  ): Promise<ProviderUsageDayView[]> =>
    Promise.all(rows.map(async (row) => {
      const usage = { ...row, sdkCostUsd: row.sdkCostUsd ?? 0 };
      return {
        day: usage.day,
        kind: usage.kind,
        providerId: usage.providerId,
        memberKey: usage.memberKey,
        model: usage.model,
        turns: usage.turns,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreateTokens: usage.cacheCreateTokens,
        amount: await estimate(usage),
      };
    }));
  return trimProviderUsageHistory({
    ...history,
    self: { ...history.self, days: await days(history.self.days) },
    relays: await Promise.all(history.relays.map(async (relay) => ({
      ...relay,
      days: await days(relay.days),
    }))),
    members: await Promise.all(history.members.map(async (member) => ({
      ...member,
      days: await days(member.days),
    }))),
  });
}
