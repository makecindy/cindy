import { runDesktopProviderWork } from './writeBarrierCore.js';
import { isDesktopProviderGroupHostOwned } from './hostOwnedGroup.desktop.js';
import { hostOwnedGroupWrite } from './hostOwnedGroupCore.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { isProviderGroupProviderId, isLocalProviderGroupId, isLocalProviderGroupMemberKey, PROVIDER_GROUP_STORAGE_MEMBER_CAP } from '../../shared/providerGroup.js';
import { currentCooling, PROVIDER_GROUP_COOLING_SCOPE_CAP, type ProviderGroupCooling, type ProviderGroupCoolingRecovery, type ProviderGroupPersistedCooling } from './cooling.js';

interface CoolingFile {
  cooling: ProviderGroupPersistedCooling;
}

const MEMBER_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,300}$/;
const MAX_PROVIDERS = 1024;

function normalize(raw: unknown, validProvider: (providerId: string) => boolean = isProviderGroupProviderId,
  validMember: (providerId: string, memberKey: string) => boolean = (_providerId, key) => MEMBER_KEY_PATTERN.test(key)): CoolingFile {
  const source = (raw as Partial<CoolingFile> | null)?.cooling;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { cooling: {} };
  const cooling: ProviderGroupPersistedCooling = {};
  for (const [providerId, members] of Object.entries(source)) {
    if (Object.keys(cooling).length >= MAX_PROVIDERS) break;
    if (!validProvider(providerId) || !members || typeof members !== 'object' || Array.isArray(members)) continue;
    const entries: Record<string, ProviderGroupCooling> = {};
    for (const [memberKey, until] of Object.entries(members as Record<string, unknown>)) {
      if (Object.keys(entries).length >= PROVIDER_GROUP_STORAGE_MEMBER_CAP) break;
      if (!validMember(providerId, memberKey)) continue;
      if (typeof until === 'number' && Number.isFinite(until) && until > 0) {
        entries[memberKey] = until;
      } else if (until && typeof until === 'object' && !Array.isArray(until)) {
        const scopes = Object.fromEntries(Object.entries(until).filter(([scope, end]) =>
          (scope === '' || /^(claude|model):.{1,512}$/.test(scope))
          && typeof end === 'number' && Number.isFinite(end) && end > 0,
        ).sort(([a], [b]) => Number(b === '') - Number(a === '')).slice(0, PROVIDER_GROUP_COOLING_SCOPE_CAP));
        if (Object.keys(scopes).length) entries[memberKey] = scopes;
      }
    }
    if (Object.keys(entries).length > 0) cooling[providerId] = entries;
  }
  return { cooling };
}

const log = desktopMakerLogger.child('provider-group');
function coolingFile(name: string, label: string, validProvider?: (providerId: string) => boolean, validMember?: (providerId: string, key: string) => boolean) {
  return createOverrideSettingsFile<CoolingFile>({
    filePath: () => ownerScopedUserDataPath(name),
    scopeKey: activeOwnerScopeKey,
    defaults: { cooling: {} },
    normalize: (raw) => normalize(raw, validProvider, validMember),
    log,
    label,
    maxBytes: 1024 * 1024 * PROVIDER_GROUP_COOLING_SCOPE_CAP,
  });
}
const store = coolingFile('provider-group-cooling.json', 'provider-group-cooling', isLocalProviderGroupId, isLocalProviderGroupMemberKey);
const accountStore = coolingFile('subscription-account-cooling.json', 'subscription-account-cooling');
const PLUGIN_ENGINE_KEY = /^[A-Za-z0-9._-]{1,200}:[a-z][a-z0-9-]{0,31}$/;
const pluginEngineAccountStore = coolingFile(
  'plugin-engine-account-cooling.json', 'plugin-engine-account-cooling', (key) => PLUGIN_ENGINE_KEY.test(key));

export function readProviderGroupCooling(): ProviderGroupPersistedCooling {
  store.invalidateIfChanged();
  return store.read().cooling;
}

export function readSubscriptionAccountCooling(): ProviderGroupPersistedCooling {
  accountStore.invalidateIfChanged();
  return accountStore.read().cooling;
}

export function mergeCooling(
  current: ProviderGroupPersistedCooling,
  next: ProviderGroupPersistedCooling,
  now = Date.now(),
): ProviderGroupPersistedCooling {
  const merged: ProviderGroupPersistedCooling = {};
  for (const providerId of new Set([...Object.keys(current), ...Object.keys(next)])) {
    const a = current[providerId] ?? {};
    const b = next[providerId] ?? {};
    const entries: Record<string, ProviderGroupCooling> = {};
    for (const memberKey of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const incoming = b[memberKey];
      const migrated = typeof a[memberKey] === 'number' && typeof incoming === 'object' && incoming[''] !== undefined;
      const scopes = migrated ? {} : currentCooling(a[memberKey], now);
      for (const [scope, until] of Object.entries(currentCooling(b[memberKey], now))) {
        scopes[scope] = Math.max(scopes[scope] ?? 0, until);
      }
      if (Object.keys(scopes).length) entries[memberKey] = scopes;
    }
    if (Object.keys(entries).length > 0) merged[providerId] = entries;
  }
  return merged;
}

function clearRecoveredCooling(current: ProviderGroupPersistedCooling, recovered?: ProviderGroupCoolingRecovery): ProviderGroupPersistedCooling {
  if (!recovered) return current;
  const { providerId, memberKey, scope, until } = recovered;
  const stored = currentCooling(current[providerId]?.[memberKey], Date.now())[scope];
  return stored === until ? clearAccountScopes(current, providerId, memberKey, [scope]) : current;
}

let groupWrites: Promise<void> = Promise.resolve();
export const writeProviderGroupCooling = hostOwnedGroupWrite(
  isDesktopProviderGroupHostOwned,
  (cooling: ProviderGroupPersistedCooling, assertWritable?: () => void, recovered?: ProviderGroupCoolingRecovery): Promise<void> => {
    const owner = activeOwnerScopeKey();
    const previous = groupWrites;
    const write = runDesktopProviderWork(() => previous.then(() => {
      if (owner !== activeOwnerScopeKey()) throw new Error('Provider group cooling scope changed');
      return store.updateAtomic(current => normalize({
        cooling: mergeCooling(clearRecoveredCooling(current.value.cooling, recovered), cooling),
      }, isLocalProviderGroupId, isLocalProviderGroupMemberKey), { assertWritable });
    })).then(() => undefined);
    groupWrites = write.catch(() => undefined);
    return write.catch((error: unknown) => {
      if (assertWritable) throw error;
      log.warn('provider group: saving cooldowns failed', { error: error instanceof Error ? error.message : String(error) });
    });
  },
);

export function writeSubscriptionAccountCooling(cooling: ProviderGroupPersistedCooling): Promise<void> {
  return updateAccountCooling(current => mergeCooling(current, cooling));
}

let accountWrites: Promise<void> = Promise.resolve();
function updateAccountCooling(edit: (current: ProviderGroupPersistedCooling) => ProviderGroupPersistedCooling): Promise<void> {
  const owner = activeOwnerScopeKey();
  const previous = accountWrites;
  accountWrites = runDesktopProviderWork(() => previous.then(async () => {
    if (owner !== activeOwnerScopeKey()) return;
    await accountStore.updateAtomic(current => normalize({ cooling: edit(current.value.cooling) }));
  })).catch((error: unknown) => {
    log.warn('subscription accounts: saving cooldowns failed', { error: error instanceof Error ? error.message : String(error) });
  });
  return accountWrites;
}

function clearAccountScopes(
  current: ProviderGroupPersistedCooling,
  bucketKey: string,
  accountId: string,
  scopes?: readonly string[],
): ProviderGroupPersistedCooling {
  const members = current[bucketKey];
  if (!members || !(accountId in members)) return current;
  const nextMembers = { ...members };
  if (!scopes) {
    delete nextMembers[accountId];
  } else {
    const existing = currentCooling(members[accountId], Date.now());
    for (const scope of scopes) delete existing[scope];
    if (Object.keys(existing).length > 0) nextMembers[accountId] = existing;
    else delete nextMembers[accountId];
  }
  const next = { ...current, [bucketKey]: nextMembers };
  if (Object.keys(nextMembers).length === 0) delete next[bucketKey];
  return next;
}

export function clearSubscriptionAccountCooling(
  providerId: string,
  accountId: string,
  scopes?: readonly string[],
): Promise<void> {
  return updateAccountCooling(current => clearAccountScopes(current, providerId, accountId, scopes));
}

export interface SubscriptionAccountCoolingStore {
  read(): ProviderGroupPersistedCooling;
  update(
    edit: (current: ProviderGroupPersistedCooling) => ProviderGroupPersistedCooling | null,
    assertWritable: () => void,
  ): Promise<void>;
}

export function createSubscriptionAccountCoolingStore(): SubscriptionAccountCoolingStore {
  const file = coolingFile('subscription-account-cooling.json', 'subscription-account-cooling');
  return {
    read() {
      file.invalidateIfChanged();
      return file.read().cooling;
    },
    update: (edit, assertWritable) => runDesktopProviderWork(() => file.updateAtomic((current) => {
      const next = edit(current.value.cooling);
      return next === null ? null : normalize({ cooling: next });
    }, { assertWritable })).then(() => undefined),
  };
}

export function readPluginEngineAccountCooling(): ProviderGroupPersistedCooling {
  pluginEngineAccountStore.invalidateIfChanged();
  return pluginEngineAccountStore.read().cooling;
}

let pluginEngineWrites: Promise<void> = Promise.resolve();
function updatePluginEngineCooling(edit: (current: ProviderGroupPersistedCooling) => ProviderGroupPersistedCooling): Promise<void> {
  const owner = activeOwnerScopeKey();
  pluginEngineWrites = pluginEngineWrites.then(async () => {
    if (owner !== activeOwnerScopeKey()) return;
    await runDesktopProviderWork(() => pluginEngineAccountStore.updateAtomic(current =>
      normalize({ cooling: edit(current.value.cooling) }, (key) => PLUGIN_ENGINE_KEY.test(key))));
  }).catch((error: unknown) => {
    log.warn('plugin engine accounts: saving cooldowns failed', { error: error instanceof Error ? error.message : String(error) });
  });
  return pluginEngineWrites;
}

export function writePluginEngineAccountCooling(cooling: ProviderGroupPersistedCooling): Promise<void> {
  return updatePluginEngineCooling(current => mergeCooling(current, cooling));
}

export function clearPluginEngineAccountCooling(
  engineKey: string,
  accountId: string,
  scopes?: readonly string[],
): Promise<void> {
  return updatePluginEngineCooling(current => clearAccountScopes(current, engineKey, accountId, scopes));
}

export const __testing = { normalize, mergeCooling };
