import { GHOST_HARNESS_MODEL_ID_MAX } from '@cindy/plugin-protocol';
import { runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { taskAccountRestore, type TaskAccountBindingOptions } from '../model-groups/taskAccountRestore.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { DEFAULT_ROUTE_STRATEGY, routeStrategyOf, type RouteStrategy } from '../../shared/routeStrategy.js';
import { MAX_SUBSCRIPTION_ACCOUNTS } from '../../shared/subscriptionAccounts.js';
import { isPluginEngineAccountId, removePluginEngineAccountsOfPlugin } from './paths.js';

export interface PluginEngineAccountConfig {
  id: string;
  paused: boolean;
  limit: number;
  limitSet?: true;
  weight: number;
  label?: string;
  lastConfirmedIdentity?: string;
  reloginIdentity?: string;
}

export interface PluginEnginePoolConfig {
  strategy: RouteStrategy;
  accounts: PluginEngineAccountConfig[];
  providers?: Record<string, { strategy: RouteStrategy }>;
  placement?: Record<string, string>;
}

export interface PluginEngineBinding {
  accountId: string;
  via?: string;
  provisional?: true;
  verifiedModel?: string;
  verifiedCatalogKey?: string;
}

interface PoolFile {
  engines: Record<string, PluginEnginePoolConfig>;
  bindings: Record<string, PluginEngineBinding>;
}

import { ENGINE_KEY_RE, PROVIDER_SUFFIX_RE } from '../../shared/pluginEngineProviderId.js';
export { ENGINE_KEY_RE, PROVIDER_SUFFIX_RE };
const MAX_ENGINES = 256;
const MAX_BINDINGS = 20_000;
const IDENTITY_MAX = 320;

export const DEFAULT_PLUGIN_ENGINE_ACCOUNT: PluginEngineAccountConfig = { id: 'default', paused: false, limit: 4, weight: 1 };
export const defaultPluginEnginePool = (): PluginEnginePoolConfig => ({
  strategy: DEFAULT_ROUTE_STRATEGY,
  accounts: [{ ...DEFAULT_PLUGIN_ENGINE_ACCOUNT }],
});

function strategyOf(value: unknown): RouteStrategy {
  return routeStrategyOf(value);
}

function normalizeAccount(raw: unknown): PluginEngineAccountConfig | null {
  const account = raw as Partial<PluginEngineAccountConfig> | null;
  if (!account || !isPluginEngineAccountId(account.id)) return null;
  const label = typeof account.label === 'string' ? account.label.trim() : '';
  const identity = typeof account.lastConfirmedIdentity === 'string' ? account.lastConfirmedIdentity.trim() : '';
  const relogin = typeof account.reloginIdentity === 'string' ? account.reloginIdentity.trim() : '';
  return {
    id: account.id,
    paused: account.paused === true,
    limit: Number.isInteger(account.limit) && account.limit! >= 1 && account.limit! <= 16 ? account.limit! : 4,
    ...(account.limitSet === true ? { limitSet: true as const } : {}),
    weight: Number.isInteger(account.weight) && account.weight! >= 1 && account.weight! <= 100 ? account.weight! : 1,
    ...(label && label.length <= 64 && !/[\u0000-\u001F\u007F]/.test(label) ? { label } : {}),
    ...(identity && identity.length <= IDENTITY_MAX ? { lastConfirmedIdentity: identity } : {}),
    ...(relogin && relogin.length <= IDENTITY_MAX ? { reloginIdentity: relogin } : {}),
  };
}

export function normalizePluginEngineAccountsFile(raw: unknown): PoolFile {
  const value = raw as Partial<PoolFile> | null;
  const engines: PoolFile['engines'] = {};
  for (const [key, pool] of Object.entries(value?.engines ?? {})) {
    if (Object.keys(engines).length >= MAX_ENGINES) break;
    if (!ENGINE_KEY_RE.test(key) || !pool || !Array.isArray(pool.accounts)) continue;
    const seen = new Set<string>();
    const accounts = pool.accounts.map(normalizeAccount)
      .filter((account): account is PluginEngineAccountConfig => !!account && !seen.has(account.id) && !!seen.add(account.id))
      .slice(0, MAX_SUBSCRIPTION_ACCOUNTS);
    const providers = Object.fromEntries(Object.entries(pool.providers ?? {})
      .filter(([suffix, provider]) => PROVIDER_SUFFIX_RE.test(suffix) && provider && typeof provider === 'object')
      .slice(0, MAX_SUBSCRIPTION_ACCOUNTS)
      .map(([suffix, provider]) => [suffix, { strategy: strategyOf((provider as { strategy?: unknown }).strategy) }]));
    const placement = Object.fromEntries(Object.entries(pool.placement ?? {})
      .filter(([accountId, suffix]) => seen.has(accountId) && typeof suffix === 'string' && Object.hasOwn(providers, suffix)));
    engines[key] = {
      strategy: strategyOf(pool.strategy),
      accounts,
      ...(Object.keys(providers).length ? { providers } : {}),
      ...(Object.keys(placement).length ? { placement } : {}),
    };
  }
  const bindings: PoolFile['bindings'] = {};
  const entries = Object.entries(value?.bindings ?? {});
  for (const [key, binding] of entries.slice(Math.max(0, entries.length - MAX_BINDINGS))) {
    if (key.length > 512 || !binding || !isPluginEngineAccountId(binding.accountId)) continue;
    const engineKey = key.slice(0, key.indexOf('|'));
    if (!ENGINE_KEY_RE.test(engineKey)) continue;
    const verifiedModel = typeof binding.verifiedModel === 'string'
      && binding.verifiedModel.trim().length > 0 && binding.verifiedModel.length <= GHOST_HARNESS_MODEL_ID_MAX
      ? binding.verifiedModel : undefined;
    const verifiedCatalogKey = typeof binding.verifiedCatalogKey === 'string'
      && binding.verifiedCatalogKey.startsWith(`${engineKey}|${binding.accountId}|`)
      && binding.verifiedCatalogKey.length <= 512
      ? binding.verifiedCatalogKey : undefined;
    bindings[key] = {
      accountId: binding.accountId,
      ...(typeof binding.via === 'string' && binding.via.length <= 300 ? { via: binding.via } : {}),
      ...(binding.provisional === true ? { provisional: true as const } : {}),
      ...(verifiedModel && verifiedCatalogKey ? { verifiedModel, verifiedCatalogKey } : {}),
    };
  }
  return { engines, bindings };
}

const store = createOverrideSettingsFile<PoolFile>({
  filePath: () => ownerScopedUserDataPath('plugin-engine-accounts.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { engines: {}, bindings: {} },
  normalize: normalizePluginEngineAccountsFile,
  log: desktopMakerLogger,
  label: 'plugin-engine-accounts',
  maxBytes: 8 * 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});

function updateAtomically(...args: Parameters<typeof store.updateAtomic>) {
  return runDesktopProviderWork(() => store.updateAtomic(...args));
}

export function readPluginEnginePool(engineKey: string): PluginEnginePoolConfig | null {
  store.invalidateIfChanged();
  return store.read().engines[engineKey] ?? null;
}

export function effectivePluginEnginePool(engineKey: string): PluginEnginePoolConfig {
  return readPluginEnginePool(engineKey) ?? defaultPluginEnginePool();
}

export async function updatePluginEnginePool(
  engineKey: string,
  edit: (value: PluginEnginePoolConfig) => PluginEnginePoolConfig,
): Promise<PluginEnginePoolConfig> {
  if (!ENGINE_KEY_RE.test(engineKey)) throw new Error('Invalid plugin engine');
  let result: PluginEnginePoolConfig | undefined;
  await updateAtomically(({ value }) => {
    result = edit(value.engines[engineKey] ?? defaultPluginEnginePool());
    return { engines: { ...value.engines, [engineKey]: result } };
  });
  return result!;
}

const bindingKey = (engineKey: string, key: string) => `${engineKey}|${key}`;

export function readPluginEngineBinding(engineKey: string, key: string): PluginEngineBinding | undefined {
  store.invalidateIfChanged();
  return store.read().bindings[bindingKey(engineKey, key)];
}

export function listPluginEngineVerifiedModels(
  engineKey: string,
  accountId: string,
  catalogKey: string,
): string[] {
  store.invalidateIfChanged();
  const prefix = `${engineKey}|`;
  const models = new Set<string>();
  for (const [id, binding] of Object.entries(store.read().bindings)) {
    if (!id.startsWith(prefix)) continue;
    if (binding.accountId !== accountId || binding.provisional) continue;
    if (binding.verifiedModel && binding.verifiedCatalogKey === catalogKey) {
      models.add(binding.verifiedModel);
    }
  }
  return [...models];
}

export async function writePluginEngineBindings(
  engineKey: string,
  keys: readonly string[],
  account: string | { inferredAccountId: string },
  via?: string,
  { onReplaced, assertCurrent, provisional, verified }: TaskAccountBindingOptions & {
    provisional?: true;
    verified?: { model: string; catalogKey: string };
  } = {},
): Promise<void> {
  const inferred = typeof account !== 'string';
  const accountId = inferred ? account.inferredAccountId : account;
  const through = {
    ...(via ? { via } : {}),
    ...(provisional ? { provisional: true as const } : {}),
    ...(verified ? { verifiedModel: verified.model, verifiedCatalogKey: verified.catalogKey } : {}),
  };
  let restore: (() => Promise<void>) | undefined;
  await updateAtomically(({ value }) => {
    if (onReplaced && keys.length === 1) {
      restore = taskAccountRestore(store, value.bindings, bindingKey(engineKey, keys[0]!), accountId, via, assertCurrent);
    }
    const bindings = { ...value.bindings };
    for (const key of keys.filter(Boolean)) {
      const id = bindingKey(engineKey, key);
      const existing = bindings[id];
      if (inferred && existing && (existing.accountId !== accountId || (existing.via && existing.via !== via))) {
        throw new Error('The task subscription account changed');
      }
      delete bindings[id];
      bindings[id] = { accountId, ...through };
    }
    return { bindings };
  }, { assertWritable: assertCurrent });
  if (restore) onReplaced?.(restore);
}

export async function updatePluginEngineBindingVerifiedModel(
  engineKey: string,
  keys: readonly string[],
  accountId: string,
  verified?: { model: string; catalogKey: string },
  assertCurrent?: () => void,
): Promise<void> {
  await updateAtomically(({ value }) => {
    const bindings = { ...value.bindings };
    let changed = false;
    for (const key of keys.filter(Boolean)) {
      const id = bindingKey(engineKey, key);
      const existing = bindings[id];
      if (!existing || existing.accountId !== accountId) continue;
      if (existing.verifiedModel === verified?.model && existing.verifiedCatalogKey === verified?.catalogKey) continue;
      const { verifiedModel: _model, verifiedCatalogKey: _catalogKey, ...base } = existing;
      bindings[id] = verified ? { ...base, verifiedModel: verified.model, verifiedCatalogKey: verified.catalogKey } : base;
      changed = true;
    }
    return changed ? { bindings } : null;
  }, { assertWritable: assertCurrent });
}

export async function deletePluginEngineBindings(
  engineKey: string,
  keys: readonly string[],
): Promise<void> {
  await updateAtomically(({ value }) => {
    const bindings = { ...value.bindings };
    let changed = false;
    for (const key of keys.filter(Boolean)) {
      const fullKey = bindingKey(engineKey, key);
      if (Object.hasOwn(bindings, fullKey)) {
        delete bindings[fullKey];
        changed = true;
      }
    }
    return changed ? { bindings } : null;
  });
}

export function hasPluginEngineAccountBinding(engineKey: string, accountId: string): boolean {
  store.invalidateIfChanged();
  const prefix = `${engineKey}|`;
  const { bindings } = store.read();
  for (const key in bindings) {
    if (key.startsWith(prefix) && bindings[key]?.accountId === accountId) return true;
  }
  return false;
}

export async function forgetPluginEngineAccountsOfPlugin(ghostId: string, assertCurrent?: () => void): Promise<void> {
  assertCurrent?.();
  const prefix = `${ghostId}:`;
  await updateAtomically(({ value }) => {
    assertCurrent?.();
    const engines = Object.fromEntries(Object.entries(value.engines).filter(([key]) => !key.startsWith(prefix)));
    const bindings = Object.fromEntries(Object.entries(value.bindings).filter(([key]) => !key.startsWith(prefix)));
    return Object.keys(engines).length === Object.keys(value.engines).length
      && Object.keys(bindings).length === Object.keys(value.bindings).length ? null : { engines, bindings };
  });
  assertCurrent?.();
  await removePluginEngineAccountsOfPlugin(ghostId);
}
