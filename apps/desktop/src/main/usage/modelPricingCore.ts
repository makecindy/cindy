import { promises as fs, statSync } from 'node:fs';
import path from 'node:path';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { gatewayLedgerCurrency, gatewayPricingCatalog } from '../../shared/modelPriceQuote.js';
import type { ModelAccessGatewayModel } from '../../shared/modelAccess.js';
import { providerSecretStorageKey } from '../../shared/providerSecrets.js';
import {
  type ModelPriceQuote,
  type ModelPricingCatalog,
  type MoneyCurrency,
} from '../../shared/regionalMoney.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';
import { currentLedgerCurrency, isLedgerCurrencyKnown, setActiveLedgerCurrency } from './ledgerCurrency.js';
import { createLogger } from '../logger.js';
import { notifyUsagePricingChanged } from './pricingChanges.js';

export { getModelPriceQuote } from '../../shared/modelPriceQuote.js';
export type {
  ModelPriceQuote as ModelPrice,
  ModelPricingCatalog as ModelPricingMap,
} from '../../shared/regionalMoney.js';

const log = createLogger('modelPricing');
const DISK_CACHE_VERSION = 9;
const DISK_CACHE_FILE = 'model-pricing.json';

export const MODEL_PRICING_CHANGED_CHANNEL = 'usage:model-pricing-changed';

interface DiskCachePayload {
  version: number;
  scope: string;
  fetchedAt: number;
  pricing: ModelPricingCatalog;
  accountCurrency: MoneyCurrency | null;
  currencyConflict?: boolean;
}

export interface ModelPricingWindow {
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload: unknown): void };
}

export interface ModelPricingPorts {
  app: { getPath(name: 'userData'): string };
  BrowserWindow: { getAllWindows(): ModelPricingWindow[] };
  getClientEndpoint(key: 'modelAccessApiBaseUrl'): string;
  resolveOwnerScopedSecretStorageKey(storageKey: string): string | null;
  hydrateAccountCurrency(userId?: string): Promise<MoneyCurrency | null>;
  noteActiveAccount(userId: string | null | undefined): void;
  rememberAccountCurrency(userId: string | null | undefined, currency: MoneyCurrency | null): void;
  onLedgerCurrencyChanged(): void;
}

export function createModelPricing(ports: ModelPricingPorts) {
const {
  app, BrowserWindow, getClientEndpoint, resolveOwnerScopedSecretStorageKey,
  hydrateAccountCurrency, noteActiveAccount, rememberAccountCurrency, onLedgerCurrencyChanged,
} = ports;

let cache: ModelPricingCatalog | null = null;
let cacheScope: string | null = null;
let cacheAt = 0;
let modelSyncInflight: Promise<unknown> | null = null;
let gatewayAccountCurrency: MoneyCurrency | null = null;
let gatewayAccountCurrencyScope: string | null = null;
let gatewayCurrencyConflictScope: string | null = null;
let activeLedgerCurrencySnapshot: MoneyCurrency | null = null;
const hydratedScopes = new Set<string>();
const hydrateInflightByScope = new Map<string, Promise<ModelPricingCatalog | null>>();
let diskWriteChain: Promise<void> = Promise.resolve();
let closed = false;
let closeWaiters = new Set<() => void>();

function resolveGatewayAccountCurrency(
  models: readonly ModelAccessGatewayModel[],
): MoneyCurrency | null {
  if (models.length === 0) return null;
  const currencies = new Set(
    models
      .map((model) => model.currency)
      .filter((currency): currency is MoneyCurrency => currency === 'CNY' || currency === 'USD'),
  );
  if (currencies.size > 1) {
    log.warn('xd gateway models returned mixed currencies; account quota currency unavailable');
    return null;
  }
  const declared = currencies.values().next().value ?? null;
  if (!declared) {
    log.warn(
      `xd gateway models declared no currency (${models.length} models); ` +
        'keeping last known ledger currency instead of guessing by region',
    );
  }
  return declared;
}

function currentKeyCacheIdentity(): string {
  try {
    const physicalKey = resolveOwnerScopedSecretStorageKey(providerSecretStorageKey('xd'));
    if (!physicalKey) return 'key=missing';
    const file = path.join(app.getPath('userData'), 'safe-storage', `${physicalKey}.enc`);
    const stat = statSync(file, { bigint: true });
    return `key=${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return 'key=missing';
  }
}

function currentScope(userId?: string): string {
  return [
    'v1',
    `region=${CURRENT_CINDY_REGION}`,
    `base=${getClientEndpoint('modelAccessApiBaseUrl').trim()}`,
    `user=${userId ?? getCurrentDbClientUserId() ?? 'anonymous'}`,
    currentKeyCacheIdentity(),
  ].join('|');
}

function diskCachePath(): string {
  return path.join(app.getPath('userData'), 'cache', DISK_CACHE_FILE);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateInputTokenPriceBands(
  value: unknown,
): ModelPriceQuote['inputTokenPriceBands'] {
  if (!Array.isArray(value)) return undefined;
  const bands: NonNullable<ModelPriceQuote['inputTokenPriceBands']> = [];
  for (const raw of value.slice(0, 32)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const band = raw as Record<string, unknown>;
    if (
      !isNonNegativeFinite(band.minInputTokens) ||
      (band.maxInputTokens !== undefined &&
        (!isNonNegativeFinite(band.maxInputTokens) ||
          band.maxInputTokens <= band.minInputTokens))
    ) {
      continue;
    }
    const next: NonNullable<ModelPriceQuote['inputTokenPriceBands']>[number] = {
      minInputTokens: band.minInputTokens,
      ...(band.maxInputTokens !== undefined
        ? { maxInputTokens: band.maxInputTokens as number }
        : {}),
    };
    let hasPrice = false;
    for (const field of [
      'inputPerMtok',
      'outputPerMtok',
      'cacheReadPerMtok',
      'cacheCreatePerMtok',
    ] as const) {
      if (isNonNegativeFinite(band[field])) {
        next[field] = band[field];
        hasPrice = true;
      }
    }
    if (hasPrice) bands.push(next);
  }
  return bands.length > 0 ? bands : undefined;
}

function validateQuote(
  value: unknown,
  providerId: string,
  modelId: string,
): ModelPriceQuote | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const quote = value as Partial<ModelPriceQuote>;
  if (
    quote.providerId !== providerId ||
    quote.modelId !== modelId ||
    (quote.currency !== 'CNY' && quote.currency !== 'USD') ||
    quote.source !== 'gateway' ||
    quote.approximate !== false ||
    !isNonNegativeFinite(quote.inputPerMtok) ||
    !isNonNegativeFinite(quote.outputPerMtok)
  ) {
    return undefined;
  }
  const next: ModelPriceQuote = {
    providerId,
    modelId,
    currency: quote.currency,
    source: 'gateway',
    approximate: false,
    inputPerMtok: quote.inputPerMtok,
    outputPerMtok: quote.outputPerMtok,
  };
  if (isNonNegativeFinite(quote.cacheReadPerMtok)) {
    next.cacheReadPerMtok = quote.cacheReadPerMtok;
  }
  if (isNonNegativeFinite(quote.cacheCreatePerMtok)) {
    next.cacheCreatePerMtok = quote.cacheCreatePerMtok;
  }
  if (quote.priority && typeof quote.priority === 'object') {
    const priority: NonNullable<ModelPriceQuote['priority']> = {};
    for (const field of [
      'inputPerMtok',
      'outputPerMtok',
      'cacheReadPerMtok',
      'cacheCreatePerMtok',
    ] as const) {
      if (isNonNegativeFinite(quote.priority[field])) priority[field] = quote.priority[field];
    }
    const bands = validateInputTokenPriceBands(quote.priority.inputTokenPriceBands);
    if (bands) priority.inputTokenPriceBands = bands;
    if (Object.keys(priority).length > 0) next.priority = priority;
  }
  const inputTokenPriceBands = validateInputTokenPriceBands(quote.inputTokenPriceBands);
  if (inputTokenPriceBands) {
    next.inputTokenPriceBands = inputTokenPriceBands;
  }
  if (
    typeof quote.costDiscount === 'number' &&
    Number.isFinite(quote.costDiscount) &&
    quote.costDiscount > 0 &&
    quote.costDiscount <= 1
  ) {
    next.costDiscount = quote.costDiscount;
  }
  if (quote.currencyInferred === true) {
    next.currencyInferred = true;
  }
  return next;
}

function validateCatalog(value: unknown): ModelPricingCatalog | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const catalog = value as Record<string, unknown>;
  if (Object.keys(catalog).length === 0) return {};
  const xdValue = catalog.xd;
  if (!xdValue || typeof xdValue !== 'object' || Array.isArray(xdValue)) return null;
  const xd: Record<string, ModelPriceQuote> = {};
  const entries = Object.entries(xdValue);
  for (const [rawModelId, rawQuote] of entries) {
    const modelId = rawModelId.trim();
    if (!modelId) continue;
    const quote = validateQuote(rawQuote, 'xd', modelId);
    if (quote) xd[modelId] = quote;
  }
  if (Object.keys(xd).length > 0) return { xd };
  return entries.length === 0 ? {} : null;
}

async function writeDiskCache(
  scope: string,
  pricing: ModelPricingCatalog,
  accountCurrency: MoneyCurrency | null,
  fetchedAt: number,
  currencyConflict: boolean,
): Promise<void> {
  try {
    const file = diskCachePath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const payload: DiskCachePayload = {
      version: DISK_CACHE_VERSION,
      scope,
      fetchedAt,
      pricing,
      accountCurrency,
      currencyConflict,
    };
    await fs.writeFile(file, JSON.stringify(payload), 'utf8');
    hydratedScopes.add(scope);
  } catch (err) {
    log.debug(
      'write model pricing cache failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function scheduleDiskCacheWrite(
  scope: string,
  pricing: ModelPricingCatalog,
  accountCurrency: MoneyCurrency | null,
  fetchedAt: number,
  currencyConflict: boolean,
): Promise<void> {
  if (closed) return Promise.resolve();
  const task = diskWriteChain.then(async () => {
    if (closed) return;
    await writeDiskCache(scope, pricing, accountCurrency, fetchedAt, currencyConflict);
  });
  diskWriteChain = task.catch(() => undefined);
  return task;
}

async function hydrateFromDisk(scope: string): Promise<ModelPricingCatalog | null> {
  if (closed) return cacheScope === scope ? cache : null;
  if (hydratedScopes.has(scope)) return cacheScope === scope ? cache : null;
  const existing = hydrateInflightByScope.get(scope);
  if (existing) return existing;
  const hydrateInflight = (async () => {
    try {
      const raw = JSON.parse(
        await fs.readFile(diskCachePath(), 'utf8'),
      ) as Partial<DiskCachePayload>;
      if (closed) return null;
      if (
        raw.version !== DISK_CACHE_VERSION ||
        raw.scope !== scope ||
        !Number.isFinite(raw.fetchedAt) ||
        Number(raw.fetchedAt) <= 0 ||
        (raw.accountCurrency !== null &&
          raw.accountCurrency !== 'CNY' &&
          raw.accountCurrency !== 'USD')
      ) {
        return null;
      }
      const pricing = validateCatalog(raw.pricing);
      if (!pricing) return null;
      if (currentScope() !== scope) return null;
      cache = pricing;
      cacheScope = scope;
      cacheAt = Number(raw.fetchedAt);
      gatewayAccountCurrency = raw.accountCurrency;
      gatewayAccountCurrencyScope = scope;
      gatewayCurrencyConflictScope = raw.currencyConflict === true ||
        (raw.currencyConflict === undefined && raw.accountCurrency === null) ||
        new Set(Object.values(pricing.xd ?? {}).filter((quote) => !quote.currencyInferred)
          .map((quote) => quote.currency)).size > 1 ? scope : null;
      const previousLedgerCurrency = activeLedgerCurrencySnapshot ?? currentLedgerCurrency();
      setActiveLedgerCurrency(raw.accountCurrency);
      activeLedgerCurrencySnapshot = currentLedgerCurrency();
      if (previousLedgerCurrency !== activeLedgerCurrencySnapshot) {
        onLedgerCurrencyChanged();
      }
      rememberAccountCurrency(getCurrentDbClientUserId(), raw.accountCurrency);
      log.debug(`hydrated model pricing cache: ${Object.keys(pricing.xd ?? {}).length} XD quotes`);
      return pricing;
    } catch (err) {
      const code =
        typeof err === 'object' && err && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code !== 'ENOENT') {
        log.debug(
          'hydrate model pricing cache failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
      return null;
    } finally {
      if (!closed) {
        hydratedScopes.add(scope);
      }
      hydrateInflightByScope.delete(scope);
    }
  })();
  hydrateInflightByScope.set(scope, hydrateInflight);
  return hydrateInflight;
}

function broadcastPricing(pricing: ModelPricingCatalog | null): void {
  notifyUsagePricingChanged();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(MODEL_PRICING_CHANGED_CHANNEL, pricing);
    }
  }
}

function replaceGatewayModelPricing(
  models: readonly ModelAccessGatewayModel[],
  authenticatedUserId?: string,
  options?: { persist?: boolean },
): ModelPricingCatalog {
  const scope = currentScope(authenticatedUserId);
  noteActiveAccount(authenticatedUserId ?? getCurrentDbClientUserId());
  gatewayAccountCurrency = resolveGatewayAccountCurrency(models);
  gatewayAccountCurrencyScope = scope;
  gatewayCurrencyConflictScope = new Set(models.map((model) => model.currency)
    .filter((currency) => currency === 'USD' || currency === 'CNY')).size > 1 ? scope : null;
  const previousEffectiveCurrency = currentLedgerCurrency();
  setActiveLedgerCurrency(gatewayAccountCurrency);
  const previousLedgerCurrency = activeLedgerCurrencySnapshot;
  activeLedgerCurrencySnapshot = currentLedgerCurrency();
  if (previousLedgerCurrency && previousLedgerCurrency !== activeLedgerCurrencySnapshot) {
    log.warn(
      `ledger currency changed: ${previousLedgerCurrency} -> ${activeLedgerCurrencySnapshot}` +
        `${gatewayAccountCurrency ? '' : ' (gateway declared none; using last known)'}`,
    );
  }
  if (previousEffectiveCurrency !== activeLedgerCurrencySnapshot) {
    onLedgerCurrencyChanged();
  }
  const persist = options?.persist !== false && !closed;
  if (persist) {
    rememberAccountCurrency(
      authenticatedUserId ?? getCurrentDbClientUserId(),
      gatewayAccountCurrency,
    );
  }
  const pricing = gatewayPricingCatalog(models, activeLedgerCurrencySnapshot);
  cache = pricing;
  cacheScope = scope;
  cacheAt = Date.now();
  if (persist) {
    hydratedScopes.add(scope);
    void scheduleDiskCacheWrite(scope, pricing, gatewayAccountCurrency, cacheAt, gatewayCurrencyConflictScope === scope);
  }
  broadcastPricing(pricing);
  return pricing;
}

function clearGatewayModelPricing(): void {
  replaceGatewayModelPricing([]);
}

function trackGatewayModelPricingSync(sync: Promise<unknown>): void {
  modelSyncInflight = sync;
  void sync.then(
    () => {
      if (modelSyncInflight === sync) modelSyncInflight = null;
    },
    () => {
      if (modelSyncInflight === sync) modelSyncInflight = null;
    },
  );
}

function isModelPricingRefreshInFlight(): boolean {
  return modelSyncInflight !== null;
}

async function getGatewayModelPricing(): Promise<ModelPricingCatalog | null> {
  const scope = currentScope();
  return cacheScope === scope ? cache : await hydrateFromDisk(scope);
}

const PRICING_SYNC_WAIT_MS = 3_000;

async function waitForModelPricingSync(): Promise<void> {
  if (closed || !modelSyncInflight) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeOnClose: (() => void) | undefined;
  try {
    await Promise.race([
      modelSyncInflight.catch(() => undefined),
      new Promise<void>((resolve) => {
        wakeOnClose = resolve;
        closeWaiters.add(resolve);
        timer = setTimeout(resolve, PRICING_SYNC_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (wakeOnClose) closeWaiters.delete(wakeOnClose);
  }
}

async function getGatewayAccountCurrency(
  authenticatedUserId?: string,
): Promise<MoneyCurrency | null> {
  await waitForModelPricingSync();
  const scope = currentScope(authenticatedUserId);
  if (gatewayAccountCurrencyScope === scope) return gatewayAccountCurrency;
  await getGatewayModelPricing();
  if (gatewayAccountCurrencyScope === scope) return gatewayAccountCurrency;
  return cacheScope === scope ? gatewayLedgerCurrency(cache) : null;
}

async function getGatewayMediaBillingCurrency(): Promise<MoneyCurrency | null> {
  const userId = getCurrentDbClientUserId();
  if (!userId) return null;
  const scope = currentScope(userId);
  noteActiveAccount(userId);
  const declared = await getGatewayAccountCurrency(userId);
  if (currentScope() !== scope || gatewayCurrencyConflictScope === scope) return null;
  if (declared) return declared;
  await hydrateAccountCurrency(userId);
  if (currentScope() !== scope || gatewayCurrencyConflictScope === scope) return null;
  return isLedgerCurrencyKnown() ? currentLedgerCurrency() : null;
}

async function getGatewayModelPricingForModel(): Promise<ModelPricingCatalog | null> {
  await waitForModelPricingSync();
  return await getGatewayModelPricing();
}

async function prewarmModelPricing(): Promise<void> {
  if (closed) return;
  try {
    await hydrateAccountCurrency();
  } catch (err) {
    log.debug(
      'hydrate account currency failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (closed) return;
  try {
    await getGatewayModelPricing();
  } catch (err) {
    log.debug('prewarm model pricing failed:', err instanceof Error ? err.message : String(err));
  }
  activeLedgerCurrencySnapshot = currentLedgerCurrency();
}

function open(): void {
  closed = false;
}

async function drain(): Promise<void> {
  closed = true;
  for (const wake of [...closeWaiters]) wake();
  closeWaiters.clear();
  while (hydrateInflightByScope.size > 0) {
    await Promise.allSettled([...hydrateInflightByScope.values()]);
  }
  await diskWriteChain;
}

function __resetModelPricingCacheForTesting(): void {
  cache = null;
  cacheScope = null;
  cacheAt = 0;
  modelSyncInflight = null;
  gatewayAccountCurrency = null;
  gatewayAccountCurrencyScope = null;
  gatewayCurrencyConflictScope = null;
  activeLedgerCurrencySnapshot = null;
  hydratedScopes.clear();
  hydrateInflightByScope.clear();
  diskWriteChain = Promise.resolve();
  closed = false;
  for (const wake of [...closeWaiters]) wake();
  closeWaiters.clear();
}

return {
  replaceGatewayModelPricing, clearGatewayModelPricing, trackGatewayModelPricingSync,
  isModelPricingRefreshInFlight, getGatewayModelPricing, getGatewayAccountCurrency,
  getGatewayMediaBillingCurrency, getGatewayModelPricingForModel, prewarmModelPricing,
  open, drain, __resetModelPricingCacheForTesting,
};
}
