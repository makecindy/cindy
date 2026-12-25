import { runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import {
  accountProviderId,
  isUpgradeSplitProvider,
  providerAccounts,
  readCreatedSubscriptionProvidersIfReadable,
  readProviderStrategy,
} from './placement.js';
import { readOpenAiLegacyAccountsIfReadable, readPool } from './store.js';

const PROVIDER_ID = /^(openai|anthropic)-sub-[a-f0-9]{8}$/;
const MAX_REPAIRS = 1024;

type RepairState = 'pending' | 'done';
interface RepairFile {
  repaired: Record<string, RepairState>;
}

function normalizeRepairFile(raw: unknown): RepairFile {
  const value = (raw as Partial<RepairFile> | null)?.repaired;
  const repaired: Record<string, RepairState> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [providerId, done] of Object.entries(value).slice(0, MAX_REPAIRS))
      if ((done === 'pending' || done === 'done') && PROVIDER_ID.test(providerId)) repaired[providerId] = done;
  }
  return { repaired };
}

const file = createOverrideSettingsFile<RepairFile>({
  filePath: () => ownerScopedUserDataPath('subscription-upgrade-split-repairs.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { repaired: {} },
  normalize: normalizeRepairFile,
  log: desktopMakerLogger,
  label: 'subscription-upgrade-split-repairs',
  maxBytes: 64 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});

async function updateRecord(owner: string, edit: (repaired: Record<string, RepairState>) => Record<string, RepairState> | null): Promise<void> {
  await runDesktopProviderWork(() => file.updateAtomic(({ value }) => {
    if (owner !== activeOwnerScopeKey()) throw new Error('Subscription account owner changed');
    const next = edit(value.repaired);
    return next ? { repaired: next } : {};
  }));
}

export function recordUpgradeSplitRepairStarted(providerId: string, owner: string): Promise<void> {
  if (!PROVIDER_ID.test(providerId)) throw new Error('Invalid subscription provider');
  return updateRecord(owner, (repaired) => repaired[providerId] ? null : { ...repaired, [providerId]: 'pending' });
}

export async function settleUpgradeSplitRepairs(owner: string): Promise<void> {
  const created = readCreatedSubscriptionProvidersIfReadable();
  if (!created) return;
  const left = Object.entries(created)
    .filter(([providerId, entry]) => isUpgradeSplitProvider(providerId, entry)
      && accountProviderId(entry.kind, entry.account) !== providerId)
    .map(([providerId]) => providerId);
  file.invalidateIfChanged();
  if (file.isUnreadable() || left.every((providerId) => file.read().repaired[providerId] === 'done')) return;
  await updateRecord(owner, (repaired) => ({ ...repaired, ...Object.fromEntries(left.map((providerId) => [providerId, 'done' as const])) }));
}

export interface UpgradeSplitRepairDeps {
  signInEvidence(kind: SubscriptionProvider, accountId: string): 'signed-in' | 'signed-out' | 'unknown';
  remoteInvocationAllowed(providerId: string): boolean;
  sharedProviderIds(): ReadonlySet<string> | null;
  hasProviderGroup(providerId: string): boolean;
  renamed(providerId: string): boolean;
  disabled(providerId: string): boolean;
}

export interface UpgradeSplitRepair {
  kind: SubscriptionProvider;
  providerId: string;
}

export function findUpgradeSplitRepair(deps: UpgradeSplitRepairDeps, onlyProviderId?: string): UpgradeSplitRepair | null {
  file.invalidateIfChanged();
  const created = readCreatedSubscriptionProvidersIfReadable();
  if (!created || !readOpenAiLegacyAccountsIfReadable() || file.isUnreadable()) return null;
  const repaired = file.read().repaired;
  let shared: ReadonlySet<string> | null | undefined;
  for (const kind of ['openai', 'anthropic'] as const) {
    const pool = readPool(kind);
    if (!pool || pool.disconnected || deps.disabled(kind)) continue;
    if (providerAccounts(kind, pool.accounts, kind)
      .some((account) => !account.paused && deps.signInEvidence(kind, account.id) !== 'signed-out')) continue;
    for (const [providerId, entry] of Object.entries(created)) {
      if (onlyProviderId !== undefined && onlyProviderId !== providerId) continue;
      if (entry.kind !== kind || repaired[providerId] === 'done' || !isUpgradeSplitProvider(providerId, entry)) continue;
      if (accountProviderId(kind, entry.account) !== providerId) continue;
      const own = providerAccounts(kind, pool.accounts, providerId);
      if (own.length !== 1 || own[0]!.id !== entry.account) continue;
      if (readProviderStrategy(providerId) !== undefined || deps.renamed(providerId) || deps.disabled(providerId)
        || deps.remoteInvocationAllowed(providerId) || deps.hasProviderGroup(providerId)) continue;
      shared ??= deps.sharedProviderIds();
      if (!shared || shared.has(providerId)) continue;
      return { kind, providerId };
    }
  }
  return null;
}
